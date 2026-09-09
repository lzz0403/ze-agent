# CTF Recursive Tree-GoT Architecture (Pi Edition)

> Status: pentest architecture upgrade implemented — structured fact sharing,
> asset graph + execution forest, evidence-scored synthesis, deterministic
> campaign control, live steering, hard-wall escalation, tool evidence,
> separated flag states, category protocols, expanded skills, campaign state,
> Credential/Session entities, and a fail-closed pentest container boundary.
> F11 Slice A observability remains a separate UI/runtime telemetry track.
>
> Base: a fork of **pi** (`pi-main`), rebuilt into a **dedicated CTF agent** —
> the binary boots straight into the CTF engine. It is not a pi feature,
> extension, or command.
>
> Primary packages: `packages/ze-agent` (the product layer, forked from
> `packages/coding-agent`), with `packages/agent` (AgentHarness runtime) and
> `packages/ai` (LLM providers) carried **unmodified** as workspace
> dependencies.
>
> Lineage: adapted from the OpenCode-oriented "idea2" spec
> (`ctf-tree-goh-architecture.opencode.bak.md`). All OpenCode references
> (`packages/core`, `packages/opencode`, `src/ctf`, `src/ctf2`, Effect fibers,
> Location policies, Session V2) are removed. The design itself — recursive
> agent trees, per-tree blackboards, death percolation, patrol supervision —
> is unchanged.
>
> Naming: the product is **澤agent** (display name and banner). ASCII
> identifiers: npm package and binary `ze-agent`, user dir `~/.ze-agent`,
> project config dir `.ze-agent`, config file `ze-agent.json`. The engine
> module stays `src/ctf/` and run artifacts stay under `.ctf/<runID>/`.

## 1. Executive Summary

The engine is a **forest of recursive agent trees**:

- A **main agent** (strategic layer, one persistent `AgentHarness` session)
  reads the challenge and generates a small set of **seed starting points** —
  genuinely different answers to "what do we probe first, and how". Each seed
  becomes the **root agent** of one tree and anchors that tree's
  **blackboard**.
- Every **tree agent** (any depth) is one persistent `AgentHarness` instance
  owning one step of one chain. It can both **execute** (run tools, attack
  the target, attempt the flag) and **decompose** (think up next-step ideas,
  each spawning one child agent). Decomposition recurses — GoT all the way
  down.
- **Ideation only goes forward.** An agent may only propose next steps that
  extend its own step; it may never re-decide an ancestor step. The width of
  every tree level is fixed by the parent at decomposition time, and only the
  parent's refill answer can widen it later.
- The **blackboard** is one document per tree, stored in the user's
  workspace. Agents inside a tree share it; agents of other trees cannot see
  it. Every record carries its **lineage** — the full agent chain from the
  root — so chains never mix. Records are never edited in content and never
  deleted; **death is a status attribute flip on the idea record**, not a new
  record.
- **Death is decided by bottom-up percolation, not by any single agent.** An
  exhausted agent files a structured report (where it is stuck, how far it
  got, what is missing); when every child idea of an idea is dead and its
  agent, asked explicitly, has no new idea, the idea record's status flips to
  `dead`. Only when the root seed record is dead is the whole tree dead.
  Death is final for agents; only an explicit **user action** can revive a
  dead idea.
- The main agent **supervises by patrolling**: every patrol interval it reads
  all blackboards, wakes stalled agents (it never injects ideas into a tree),
  archives dead trees, plants new seed trees while budget remains, and runs
  the terminal phase (verify + writeup) once a remotely evidenced flag exists
  or the forest is exhausted.

From the original design the engine keeps: the execution-state/belief-state
split, scoped failure evidence, the strict remote-flag proof standard,
untrusted output normalization, safe artifact paths, and the agent harness as
the execution boundary.

Pi-specific implementation summary (details in §12–§14): the orchestrator is
plain TypeScript async with `AbortController` — no Effect; tree agents are
in-process `AgentHarness` instances with per-agent JSONL session stores;
structured turn output is enforced by a custom terminating tool; isolation is
enforced at the projection, prompt, and `tool_call`-hook levels; tests run on
vitest.

## 2. Design Principles

### 2.1 Divergence lives at the starting points

The main agent's creative job is seed diversity, not full plans. Two seeds
that differ only in payload wording are one seed. The main agent must not
spawn two trees whose starting points are materially the same.

### 2.2 Creativity is delegated into the trees

Once a tree exists, all ideation inside it belongs to tree agents. The main
agent never injects ideas into a tree; it only schedules (spawn, wake, plant
new trees, terminate). This keeps the global view from anchoring local
search, and keeps each tree's reasoning chain internally coherent.

### 2.3 Ideation only goes forward

An agent's ideas must be **next steps strictly downstream of its own step**.
It must not propose possibilities parallel to its parent's step, parallel to
its own step, or otherwise re-decide an ancestor's branching. The orchestrator
enforces this structurally: accepted ideas are attached only as children of
the authoring agent's own node; proposals whose stated parent step is not the
author's own step are rejected. Consequences:

- The breadth of each level is decided once, by the parent, at decomposition
  time.
- The only way to widen a level afterwards is the parent's refill answer
  (Section 5.2), itself capped (Section 9).
- If an ancestor missed an alternative, that is surfaced upward through
  exhaustion reports (the `missing` field), never by sideways proposals.

### 2.4 Every agent can execute and decompose

There is no leaf/worker caste. An agent executes when it judges its step
directly solvable; it decomposes when the step branches into competing
follow-ups; it re-thinks from the failure reason when execution hits a wall.
"Execute" vs "decompose" is a per-turn decision made on evidence.

### 2.5 Death is an AND over the subtree, recorded as a status flip

A failed step never kills an idea. An idea dies only when every child idea is
dead **and** its agent either filed a valid exhaustion report or, asked
explicitly, confirmed it has no new idea. The ruling is written by flipping
the idea record's `status` to `dead` and filling its `death` attribute
(reason + evidence references) — never by appending a new record and never by
deleting anything. "Why is this dead" stays auditable on the record itself.
Death is final for agents and the orchestrator; the only way back is an
explicit user action (Section 5.6).

### 2.6 Content is immutable; only status may change

Blackboard records are never edited in content and never removed. The only
permitted mutations are the `status`/`death` transition on an idea record
(by the orchestrator, through Section 5) and its reversal (by the user,
through Section 5.6).

### 2.7 Isolation scope is the tree

Within a tree, agents share everything (observations, ideas, dead records
with their reasons). Across trees, nothing is shared — not even verified
observations. Cross-tree duplicate work is the accepted price of true
independence. The main agent is the only reader with global visibility, and
it uses that visibility only for scheduling and seed dedup. Isolation is
enforced at three levels: agents are never given blackboard paths, they are
instructed not to look for them, and a `tool_call` hook denies file access
under `.ctf/` for tree agents (§14.4).

### 2.8 Lineage discipline

Before ideating, an agent must read the blackboard and establish its own
lineage: the exact chain from the root to itself. It must not treat another
chain's intermediate conclusions as its own premises, and it must not propose
an idea whose fingerprint already exists on its tree's blackboard — alive or
dead.

### 2.9 Structured cross-tree facts and the asset graph

Pentest collaboration uses a dual model. The recursive trees remain the
execution model and keep observations, claims, plans, and free-form reasoning
isolated per tree. A tree may explicitly publish only an evidence-backed
structured `fact` record (`asset`, `service`, `finding`, `access`, or `route`)
with references to observation/claim records already on that tree. The
orchestrator validates and deduplicates those records into
`Forest.sharedFacts`; later tree projections and the Main digest receive a
bounded view of that registry. The asset attack graph is a pure projection of
the registry, while the forest remains the execution-lineage graph. This gives
horizontal collaboration without cross-tree thought leakage.

## 3. Roles

### 3.1 Main agent (strategic layer)

One persistent `AgentHarness` session per run. Responsibilities:

1. **Seed generation**: read the confirmed scope and produce seed proposals —
   each a concrete first probe with a rationale, an expected observation, and
   a **priority** (higher = more promising). Seeds are deduplicated by
   fingerprint; when more than `maxTrees` unique seeds remain, the top
   `maxTrees` by priority win (ties break by listed order). Leftover seeds
   are kept in the run record for later planting decisions.
2. **Spawn**: create one root agent, one seed idea record, and one
   blackboard per winning seed.
3. **Patrol**: every `patrolIntervalSec`, read all blackboards and agent
   states, then:
   - stalled tree (no new records within the window, live agents exist) →
     **wake** the responsible agent (Section 7);
   - dead tree (root seed record dead) → archive it; it is never auto-revived
     (only the user can revive, Section 5.6);
   - budget remaining and a genuinely new starting point in mind (from the
     leftover seeds or a new idea) → plant a new tree;
   - verified flag present → start the terminal phase;
   - all trees dead and no new seed, or budgets exhausted → finish with the
     unresolved report.
4. **Terminal phase**: run verification and writeup (Section 8).

The main agent never writes ideas into a tree's blackboard and never runs
exploits itself.

### 3.2 Tree agent (any depth)

One persistent `AgentHarness` per agent (Section 14.1). Per turn, the agent:

1. reads its blackboard projection (own lineage in full, tree-wide evidence
   and dead records within caps);
2. establishes its lineage explicitly in its reasoning;
3. acts on its assigned step:
   - **execute** when the step is directly actionable (probe, payload, flag
     attempt) — report concrete observations, not plans;
   - **decompose** when the step branches — emit up to `maxIdeasPerTurn`
     concrete, non-duplicate **next-step** ideas (forward only, §2.3);
   - **re-think** after a failed execution — analyze the blocker and either
     retry with a changed approach or decompose from the failure reason;
4. ends the turn by calling the `submit_turn_result` tool with its structured
   output; the orchestrator appends the resulting records to the blackboard
   and spawns child agents for accepted ideas;
5. when it has no way forward, files the structured **exhaustion report**
   (mandatory fields, Section 5.1) through the same tool;
6. later, when woken with "all child ideas of your idea are dead", answers
   the explicit refill question (bounded by `maxRefillsPerIdea`): produce a
   genuinely new next-step idea, or confirm none exists — a "none" answer
   must itself carry the four-field exhaustion payload.

### 3.3 Root agent

The first tree agent, spawned from a seed. Two extra duties:

- its agent ID anchors the tree's blackboard (the tree is named by its root);
- when its seed idea record is dead, its exhaustion report goes to the main
  agent — that report is the tree's death certificate.

## 4. The Tree Blackboard

### 4.1 Storage and integrity

- Blackboards live **in the user's workspace**:
  `<worktree>/.ctf/<runID>/trees/<rootAgentID>/blackboard.json`. All other
  run artifacts live under the same run directory.
- One JSON document per tree, rewritten atomically (write temp + rename;
  §14.2 for the Windows fallback).
- **Only the orchestrator reads and writes the file.** Agents never touch
  the filesystem for the blackboard; they receive projections in their
  prompts and return records through the `submit_turn_result` tool, which the
  orchestrator validates, normalizes, and merges. This keeps agent output in
  the "untrusted data" pipeline and keeps integrity guarantees enforceable.
  The `tool_call` hook additionally denies agent file access under `.ctf/`
  (§14.4).
- There is no content-edit or delete path. The only mutations are the
  `status`/`death` transition on idea records and its user-initiated
  reversal (§2.6).

### 4.2 Record model

```ts
type Lineage = readonly string[] // agent IDs, root first, self last

type RecordKind =
  | "observation" // concrete thing an agent saw (local | remote | artifact | tool)
  | "claim" // belief: statement, status, evidence refs, assumptions
  | "idea" // proposed next step: title, prompt, fingerprint, status
  | "exhaustion" // agent -> parent: blockedAt, progress, missing, tried
  | "flag" // candidate flag with remote proof fields
  | "tool-evidence" // orchestrator-captured tool input/output digest
  | "fact" // evidence-backed structured fact promoted across trees
  | "note" // free-form, low-priority

type BlackboardRecord = {
  readonly id: string
  readonly tree: string // root agent ID
  readonly lineage: Lineage
  readonly author: string // agent ID ("main" for main-agent records)
  readonly kind: RecordKind
  readonly ts: number
  readonly refs: readonly string[]
  readonly payload: Record<string, unknown>
}

// Idea records additionally carry:
type IdeaStatus = "alive" | "dead"
type IdeaDeath = {
  readonly reason: string
  readonly evidence: readonly string[] // record IDs: child deaths + exhaustion reports
  readonly at: number
}
type IdeaRevival = {
  readonly reason: string
  readonly by: "user" // revival only ever comes from an explicit user action
  readonly at: number
}
```

Kind-specific payloads:

- `idea`: `{ title, prompt, fingerprint, parentStep: string, status:
  "alive" | "dead", death?: IdeaDeath, revival?: IdeaRevival }` —
  `fingerprint` is `normalizeIdeaKey(title + prompt)`, a small pure helper in
  the tree module (§13.2), used for per-tree dedup. `parentStep` identifies
  the step the idea extends; the orchestrator rejects ideas whose
  `parentStep` is not the author's own step (§2.3). Every agent except the
  root corresponds to exactly one idea record (the idea it was spawned for);
  the root corresponds to the seed idea record. Dead ideas' fingerprints also
  block re-proposal — dead ground is not re-tread (revival is the user's
  channel, §5.6).
- `exhaustion`: `{ blockedAt: string, progress: string, missing: string,
  tried: readonly { idea: string; result: string }[] }`. All four fields are
  mandatory: where it is stuck, how far it got, what plausibly remains that
  could unblock the chain, and what was tried with results. Incomplete
  reports are rejected.
- `flag`: the remote-proof shape — `status`, `target`, `command`,
  `candidateFlag`, plus a matching `observation` record (§6).
- `direction`: `{ text: string, scope: "forest" | string }` — the user's
  mid-run steering, authored as `"user"`, merged by the orchestrator into
  the forest digest and every live tree's blackboard (§14.27). Direction
  records are evidence-neutral: they never satisfy a claim or a flag proof,
  and agents must treat them as guidance, not as observations.

### 4.3 Read model (projection)

An agent's prompt context contains exactly:

1. its full lineage chain with each ancestor's step and outcome (uncapped);
2. tree-wide observations (≤ 16) and verified/supported claims (≤ 12);
3. the tree's dead idea records with their death reasons (≤ 12), so dead
   ground is not re-tried;
4. for refill turns: the exhaustion reports of the relevant children —
   including each child's `missing` field, which is the raw material for a
   refill idea;
5. unresolved user `direction` records (≤ 4, newest first) — steering from
   the operator, labeled as guidance (§14.27).

It never contains other trees' records, and it never contains the main
agent's global reasoning.

## 5. Death Percolation Protocol

The protocol is driven by the orchestrator evaluating pure functions over the
blackboard; the only LLM input is the refill answer (5.2). Because every
agent corresponds to exactly one idea record, "route death" and "chain death"
are the same operation: flipping that idea record's status.

### 5.1 Exhaustion report

An agent files an exhaustion report when all of its child ideas are dead
(including the zero-children case) and it has no untried idea. The report
(blockedAt / progress / missing / tried) is merged into the tree blackboard
and addressed to its parent. A valid exhaustion report doubles as a "no new
idea" refill answer: if all child ideas of the reporter's own idea are dead,
the orchestrator flips the reporter's idea immediately (5.2 step 3).

### 5.2 Idea invalidation with evidence-scored synthesis

When every child idea spawned from idea I (owned by agent X) has status
`dead`:

1. A pure `synthesisViable(tree, ideaID)` pre-filter checks whether X's
	 descendant subtree contains usable observation, exhaustion, or adjudicated
	 claim evidence. A zero-evidence barrier skips the model turn.
2. While X has used fewer than `maxRefillsPerIdea` synthesis attempts
	 (default 2), the orchestrator wakes X with a bounded descendant-evidence
	 projection. X may return at most one executable, forward-only idea whose
	 `evidence` field cites records in that descendant subtree.
3. If X produces a valid cited idea, it is merged and one child is spawned —
	 I lives on; the AND is always evaluated over the current child set.
4. If X confirms it has none (with the four-field exhaustion payload), the
	 subtree has no usable evidence, or
	 the refill cap is already reached, the orchestrator flips I's `status` to
   `dead` and fills `death` with the reason and references to the child idea
   records and exhaustion reports.

The topology remains a single-parent execution tree. Aggregation is an
evidence-citing operation, not a DAG edge, and cross-tree inputs remain limited
to structured global facts.

### 5.3 Upward reporting

Only after its own idea record is `dead` may an agent's exhaustion report to
its parent be merged. Reporting upward before that is a protocol violation
and is rejected. The parent then treats the child as one dead branch in its
own AND evaluation, and the protocol recurses upward.

### 5.4 Tree death

When the root's seed idea record flips to `dead`, the root's exhaustion
report goes to the main agent. The tree is dead: no wakes, no new children,
blackboard kept read-only for the final report.

### 5.5 Failure is not exhaustion

A provider error, parse failure, timeout, or tool failure is an execution
failure recorded in the orchestrator's agent state; it never counts as an
exhaustion report and never flips a status. Handling is defined in
Section 14.14, with the F10 additions in §14.31–33 (missing-submit nudge,
salvage continuation, and the retry circuit breaker).

### 5.6 User-initiated revival

Death is final for agents and the orchestrator — no agent output, patrol
decision, or refill answer can flip a `dead` record back. The single
exception is an explicit **user action**: a `revive <recordID> <reason>`
line typed in the engine's interactive session (the input layer recognizes
this command outside the normal prompt path, §14.19):

- the record's `status` returns to `alive`; its `death` attribute is kept
  for history and an `IdeaRevival` attribute (reason, `by: "user"`, time) is
  added;
- revival is per-record and never cascades: children that were dead stay
  dead;
- the agent owning the revived idea is woken with a refill-style turn so the
  chain resumes from that point;
- if the revived record is the seed idea of an archived tree, the tree is
  un-archived and patrol coverage resumes;
- every revival is visible in the final writeup.

## 6. Execution and Flag Verification

- Every tree agent runs with tools scoped per role via `activeToolNames`
  (e.g. recon agents get read-only sets); the `tool_call` hook applies the
  engine's policy layer per agent turn (§14.4, §17).
- Execute-vs-decompose is the agent's per-turn choice, made on evidence and
  stated in its output.
- Flag acceptance uses the `verifiedRemoteFlag` standard, reimplemented as a
  pure function in the tree module (§13.2):
  `remoteExploit.status = "candidate"`, a non-placeholder candidate flag, the
  remote target, the executed command, and a `remote` observation containing
  the same flag, with top-level and nested flags in agreement.
- When the scope carries a flag template (`--flag-template`, scope file, or
  the launch wizard), the candidate must additionally full-match that regex
  anchored (`^(?:template)$`); non-matching candidates fail the gate, and a
  template that does not compile counts as a mismatch (§6.1).
- The deterministic gate is only stage one (§14.9, F12): a gate-passed flag
  record joins the operator queue and the search CONTINUES; only the human
  operator's confirmation sets the flag, halts the remaining trees (their
  harness sessions are aborted but preserved on disk for the report), and
  starts the terminal phase. A rejection voids the candidate and wakes its
  author with the reason.
- Multi-flag challenges (F13/F14): when the scope carries `flagCount` > 1
  (`--flag-count`, scope file, or the launch wizard; 1–32, default 1), the
  run collects the slots `flag1..flagN` PER TREE instead of a single flag
  (F14: slot uniqueness is `(tree, slot)` — every tree fills its own
  `flag1..flagN`). A solutionProof names its target slot in its optional
  `slot` field and may carry soft context (`target`/`port`/`service`/`vuln`)
  that feeds the claimed-attack-surface views; the operator's confirmation
  (`flag accept <recordID> [slot]`) fills exactly one slot in the
  candidate's tree and the search CONTINUES — only every tree's slots
  confirmed (and the operator queue drained) halts the forest and starts
  the terminal phase. Confirmed slots persist as `Forest.flagSlots` in
  `forest.json`. A gate-passed candidate also wakes its author
  automatically (F14 continuation): the flag is a milestone, not the end —
  the agent pushes deeper (privilege escalation, root flags, lateral
  recon) while the operator decides.
- Local placeholder flags stay in local-lab records and never qualify.

## 7. Supervision: Patrol and Wake

- The patrol loop is a plain async loop in the orchestrator
  (`while (!signal.aborted) { tick(); await sleep(patrolIntervalSec, signal) }`),
  ticking every `patrolIntervalSec` (default 120s, user-configurable). It is
  cheap: it reads blackboards and agent states and only schedules turns.
- **Stall detection** (pure function): a tree is stalled when it is not dead,
  has no running agent, and its newest blackboard record is older than the
  window.
- **Wake target** (confirmed rule): the deepest agent on the stalled chain
  that still has untried ideas; fallback: the root agent. **Wake** = a new
  `prompt()` call on the target agent's existing harness with a fresh
  projection. An agent that is currently running is never woken (its harness
  would reject the call with `busy`; the scheduler serializes per agent).
- Turn scheduling priority when work competes: refill turns first (they are
  on the death path), then newly spawned agents in FIFO spawn order, then
  stall-wake turns.
- The main agent's patrol decision (wake / plant / terminate) is itself an
  LLM turn over a compact digest of all trees — counts, newest activity,
  dead-idea digest, budget usage. This is the only place global visibility
  enters an LLM context.
- **Hard-wall escalation** (F8, §14.25): the patrol also computes a
  deterministic hard-wall signal from the blackboards (no LLM involved).
  When every live tree's newest verified evidence converges on the same
  environmental blocker — target unreachable, byte-identical error responses
  across paths/methods, or a WAF intercepting everything — the engine pauses
  scheduling and asks the user through the existing `askUser` channel:
  continue, steer (§14.26), or abort. One escalation per wall signature per
  run; the user's "continue" snoozes that signature for the rest of the run.
- Interrupting the engine (Ctrl+C, shutdown) cancels the whole operation
  tree: a root `AbortController` fans out to every harness's `abort()`, and
  each harness's durable session stays on disk.

## 8. Terminal Phase

Run as fresh, dedicated `AgentHarness` sessions with restricted tool sets:

- **verify**: independently reproduce the candidate's proof — re-run the flag
  record's proof command (read + bash, the same §13.6 scope gate as every
  tree agent) and accept only when the fresh output contains the candidate
  verbatim; missing artifacts, unrunnable commands, or flag-less output are
  `unresolved` with the gap named, and record-shape self-consistency alone
  never accepts (F12).
- **writeup**: reproducible steps along the winning lineage; per-tree digests
  including dead ideas and their death reasons; explicit verdict —
  remote-verified, local-only, or unresolved; references to blackboards,
  agent sessions, and artifacts. User revivals are listed.

When the forest ends without a flag, the writeup is the unresolved report:
per-tree explored chains, death reasons, and the most promising untried
ideas still on the blackboards (including ideas refused by budget
admission).

## 9. Budgets and Configuration

All budgets are constants with defaults in the first implementation and must
become user-configurable (CLI flags + `ze-agent.json`) before the milestone
is called done.

| Budget                | Default | Meaning                                          |
| --------------------- | ------- | ------------------------------------------------ |
| `maxTrees`            | 6       | seed trees (plus later plantings count too)      |
| `maxDepth`            | 5       | max lineage length in a tree                     |
| `maxNodesPerTree`     | 16      | agents per tree                                  |
| `maxTotalNodes`       | 48      | agents across the forest                         |
| `maxIdeasPerTurn`     | 3       | decomposition fan-out per agent turn             |
| `maxRefillsPerIdea`   | 2       | refill questions per idea before forced death    |
| `maxConcurrentAgents` | 6       | agent turns running at once across the forest    |
| `agentTurnTimeoutSec` | 600     | per-turn timeout; a timeout is execution failure |
| `maxAgentRespawns`    | 2       | same-session salvage continuations                |
| `maxConsecutiveAgentFailures` | 3 | failed turns before the wake circuit opens     |
| `patrolIntervalSec`   | 120     | main agent patrol cadence                        |
| `mainReconTimeoutSec` | 180     | F11 Main Scout wall-time budget                  |
| `mainReconMaxToolCalls` | 12    | F11 Main Scout tool-call budget                  |
| `mainReconCommandTimeoutSec` | 90 | F11 per-command Scout cap                      |
| `mainRouteTimeoutSec` | 60      | F11 submit-only Router timeout                   |

Enforcement is **admission control at spawn time**: the orchestrator refuses
child spawns that would exceed depth, per-tree, or total budgets; refused
ideas stay on the blackboard as untried, so the writeup can mention them.

Budgets are not allocated down chains in v1 (no per-chain quotas); the hard
caps above plus the parent's natural judgment are enough. Per-chain budget
grants are a follow-up if trees prove lopsided.

## 10. Data Model

Orchestrator-side state, all serializable:

```ts
type AgentState = "active" | "waiting" | "dead" | "failed"

type TreeAgent = {
  readonly id: string
  readonly tree: string
  readonly lineage: Lineage
  readonly parent?: string
  readonly ideaRecord: string // blackboard record this agent was spawned for
  readonly sessionFile?: string // path to the agent's JSONL harness session
  readonly children: readonly string[]
  readonly refills: number
  readonly respawns: number
  readonly state: AgentState
  readonly lastTurnAt: number
}

type Tree = {
  readonly root: string
  readonly seedIdea: string // seed idea record ID
  readonly agents: Record<string, TreeAgent>
  readonly records: Record<string, BlackboardRecord>
  readonly dead: boolean
}

type Forest = {
  readonly runID: string
  readonly trees: Record<string, Tree>
  readonly budgets: Budgets
  readonly flag?: string
  readonly flagSlots?: FlagSlot[] // F13/F14: { slot, flag, tree, recordId, target?/port?/service?/vuln?, at } per confirmed slot — F14: uniqueness is (tree, slot)
  readonly leftoverSeeds?: SeedProposal[]
  readonly sharedFacts?: SharedFact[]
  readonly directions?: OperatorDirection[]
  readonly hardWalls?: HardWallState[]
  readonly flagVerifications?: FlagVerification[]
  readonly credentials?: CredentialEntity[]
  readonly sessions?: SessionEntity[]
  readonly campaign?: CampaignState
}
```

IDs are human-readable and hierarchical: agents `t<treeSeq>/a<agentSeq>`
(roots `t1/a0`, `t2/a0`, ...), records `t<treeSeq>/r<recordSeq>`. This makes
lineages legible and keeps the revival command (`revive t2/r7 ...`) typable.

Pure functions over the blackboard (live in `packages/ze-agent/src/ctf/tree/`,
no pi imports — unit-testable in isolation):

- `mergeRecords(tree, records) -> Tree` — validates lineage; rejects
  duplicate idea fingerprints (alive or dead); rejects ideas whose
  `parentStep` is not the author's own step; rejects exhaustion reports
  missing any mandatory field; rejects upward exhaustion reports while the
  author's idea record is alive.
- `childrenDead(tree, ideaID) -> boolean` — every child idea of the idea has
  status `dead`.
- `ideaDead(tree, ideaID) -> boolean` — status is `dead`.
- `treeDead(tree) -> boolean` — the seed idea record is `dead`.
- `killIdea(tree, ideaID, death) -> Tree` — orchestrator-only status mutator;
  requires `childrenDead` first and fills `death` (§5.2).
- `reviveIdea(tree, ideaID, reason) -> Tree` — user-action-only reversal;
  sets status back to `alive`, keeps `death` for history, adds `revival`;
  never cascades (§5.6).
- `stalledTrees(forest, now, windowSec) -> string[]` — activity-window check.
- `projectionFor(tree, agentID, caps) -> Projection` — Section 4.3.
- `verifiedRemoteFlag(payload, observation) -> boolean` and
  `isLocalPlaceholderFlag(candidate) -> boolean` — Section 6.
- `normalizeIdeaKey(text) -> string` — idea fingerprinting (NFKC, lowercase,
  strip punctuation, collapse whitespace).

Percolation decisions are computed by these functions; the orchestrator only
asks the refill question and applies the resulting merges or status flips.

## 11. Lifecycle Walkthrough

1. User confirms scope; the main agent proposes six seeds with priorities;
   the top four win: A (directory/backup leak surface), B (parameter
   injection surface), plus two others. Root agents, seed idea records, and
   blackboards are created in the workspace.
2. B probes once, finds parameter filtering, decomposes forward into
   "error-based injection" and "time-based blind injection" — two child idea
   records, two child agents B1, B2.
3. B1 executes, hits a WAF, re-thinks from the blocker and spawns B1a
   ("encoding bypass"). B1a fails too and has no new idea → B1a files its
   exhaustion report (blockedAt: WAF on encoded payloads; progress: bypass
   confirmed reachable; missing: a transport-level evasion) → B1a's idea
   flips to `dead`. B1 is asked the refill question, has nothing new → B1's
   idea flips to `dead` and B1's exhaustion report goes to B.
4. B2 is still running, so B's AND is not met. Reading the blackboard, B
   sees B1's `missing` field and proposes "second-order injection" → B3.
5. B2 and B3 eventually exhaust → all of B's child ideas dead → B's seed
   idea record flips to `dead` → B reports to the main agent → tree B is
   archived.
6. On the same patrol tick the main agent sees tree A producing records (no
   intervention) and tree B dead. Budget remains, so it plants the
   highest-priority leftover seed (authentication logic surface).
7. A deep chain in tree A executes a remote exploit and returns a flag
   record that passes `verifiedRemoteFlag`. The forest halts; verify +
   writeup run; the final response references the winning lineage and every
   tree's blackboard.

## 12. Pi Mapping

### 12.1 Design concept → pi mechanism

| Design concept                        | pi mechanism                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Persistent multi-turn tree agent      | `AgentHarness` (`packages/agent/src/harness`); one `prompt()` per turn, context accumulates in the session |
| Main agent / terminal sessions        | same `AgentHarness`, different system prompt and tool set                                                  |
| Exactly one structured output per turn | custom terminating tool `submit_turn_result` (TypeBox schema); orchestrator captures `details` via the `tool_result` hook and ends the turn with `terminate: true` |
| Projection injection                  | rendered into the turn prompt; optionally refreshed per LLM call via the `context` hook                    |
| Tool gating per role                  | per-harness `activeToolNames` (e.g. read-only for verify sessions)                                         |
| Blackboard isolation hardening        | `tool_call` hook returns `{ block, reason }` for any path under `.ctf/` in tree-agent harnesses            |
| Patrol loop                           | plain async loop with abort-aware sleep; no Effect                                                         |
| Turn timeout                          | `streamOptions.timeoutMs` on the harness, `abort()` as orchestrator backstop                               |
| Cancellation tree                     | root `AbortController` in the engine; per-harness `abort()` / `requestShutdown()`                          |
| Agent session durability              | `jsonl-store` per agent under `.ctf/<runID>/trees/<root>/sessions/<agentID>.jsonl`                         |
| Merge serialization                   | single async queue drained sequentially in the orchestrator                                                |
| Budget/token accounting               | `AssistantMessage.usage` returned by every `prompt()`                                                      |
| Model/provider config                 | pi model registry + settings; per-role overrides (`mainModel`, `treeModel`)                                |
| User interaction (confirm, revive)    | the engine's interactive session (reduced interactive mode kept from coding-agent)                         |
| Tests                                 | vitest                                                                                                     |

### 12.2 What changed relative to the original spec

- `packages/core`, `packages/opencode`, `src/ctf/`, `src/ctf2/` are gone.
  The engine is `packages/ze-agent/src/ctf/`; the pure tree algebra lives
  beside it in `packages/ze-agent/src/ctf/tree/` instead of a core package.
- Effect (fibers, `Effect.Queue`) is replaced by plain async/await,
  `AbortController`, and a hand-rolled async merge queue.
- OpenCode's Location policy and permission system do not exist in pi (pi
  has no built-in sandbox). Replaced by: per-role `activeToolNames`, the
  `tool_call` hook policy layer, and a recommended Docker profile for live
  targets (§17).
- The idea1 reuse list (`safeArtifactPath`, `verifiedRemoteFlag`,
  `parseStructuredJson`, `normalizeRouteKey`, `isLocalPlaceholderFlag`) was
  OpenCode code and does not exist here. Each is reimplemented fresh as a
  small pure helper in `ctf/tree/` with the same contract (§13.2); the
  specs they implement are unchanged.
- "One-shot child sessions" vs "persistent child sessions" is no longer a
  risk: `AgentHarness.prompt()` is natively multi-turn and each turn runs a
  full agentic loop. The P0.1 spike from the original plan is deleted; the
  remaining spike items are the structured-output turn contract and
  Windows rename atomicity (§19.2).
- Structured output is enforced by the `submit_turn_result` tool rather
  than by parsing free text (`parseStructuredJson` fallback is dropped in
  v1: a turn that ends without the tool call is a parse failure, §14.14).
- The idea1/idea2 comparison table is dropped — there is no idea1 engine in
  this codebase; this document is the only engine spec.
- Session metadata keys, agent registration, and prompt-path interception
  are replaced by the fork model: the binary *is* the engine (§13.1).

## 13. Implementation Plan

### 13.1 Fork layout

```text
pi-main (fork)
├── packages/agent          # unmodified — AgentHarness runtime, tools, loop
├── packages/ai             # unmodified — LLM providers
├── packages/tui            # kept, optional — future forest dashboard
├── packages/coding-agent   # unmodified upstream reference; deleted once cutover is stable
└── packages/ze-agent      # copy of coding-agent, renamed — the product we own
    ├── src/main.ts         # boots into CTF intake instead of the coding REPL
    ├── src/cli.ts          # binary entry; CTF flags (target/scope/budgets)
    ├── src/config.ts       # APP_NAME, agent dir (~/.ze-agent), package name
    └── src/ctf/            # the engine (all new code)
```

Fork rules:

1. `packages/agent` and `packages/ai` are **never edited**. If a change
   seems necessary, stop and find a hook, a wrapper, or an option instead —
   this keeps upstream bugfix merges viable.
2. The copy is renamed immediately: `package.json` name/bin, `APP_NAME`,
   `getAgentDir()` → `~/.ze-agent`, session dir. Nothing may collide with a
   locally installed pi.
3. coding-agent residue (extensions, skills, package-manager, coding
   prompts, unused modes) is stripped **incrementally after cutover**, never
   before the engine runs end-to-end.
4. The upstream remote is kept configured; engine work happens on the fork's
   main line.

### 13.2 `packages/ze-agent/src/ctf/` (new)

Pure core (no pi imports, fully unit-testable):

- `tree/types.ts` — the §10 types plus `Budgets` and defaults (§9).
- `tree/ids.ts` — hierarchical ID helpers (`t<tree>/a<seq>`, `t<tree>/r<seq>`).
- `tree/fingerprint.ts` — `normalizeIdeaKey`.
- `tree/merge.ts` — `mergeRecords` with all validations (§10).
- `tree/death.ts` — `childrenDead`, `ideaDead`, `treeDead`, `killIdea`,
  `reviveIdea`.
- `tree/projection.ts` — `projectionFor`, `stalledTrees`.
- `tree/flag.ts` — `verifiedRemoteFlag`, `isLocalPlaceholderFlag`.
- `tree/paths.ts` — `safeArtifactPath` (run-dir confinement checks).

Engine (imports pi):

- `blackboard.ts` — workspace store: run-directory creation, atomic
  load/save of `blackboard.json` / `forest.json`, mutations only via the pure
  functions, single merge queue (§14.13).
- `agent-runner.ts` — tree-agent lifecycle: harness factory (session store,
  tools, `toolContext`, `streamOptions`), turn dispatch (execute / decompose
  / refill / wake), `submit_turn_result` tool definition, output capture via
  `tool_result` hook, timeout and respawn handling.
- `main-agent.ts` — main-agent harness: seed generation, patrol loop, stall
  wake, leftover-seed planting, tree archiving, terminal phase.
- `engine.ts` — intake state machine (collect → confirm → run), `runForest`
  orchestrator, percolation driver, scheduler (concurrency pool at
  `maxConcurrentAgents`, turn priority §7), root `AbortController`.
- `prompts.ts` — prompt builders: worker contract, projection rendering,
  refill question, seed generation, verify/writeup.
- `output.ts` — validation and normalization of untrusted turn output into
  record collections (field-by-field; rejects malformed entries without
  dropping valid ones).
- `progress.ts` — console progress renderer (§14.22).
- `config.ts` — budget/config plumbing (CLI flags + `ze-agent.json`); the
  first-boot self-check seeds the user-level config when none exists.
- `web/` — the embedded control-plane server and SPA (F6, §13.8).

### 13.3 Worker prompt contract

Prompt text for tree agents: lineage discipline; read-before-ideate;
**forward-only ideation** (next steps of your own step only, never
alternatives parallel to any ancestor step); execute-vs-decompose decision;
end every turn with exactly one `submit_turn_result` call carrying `action`
plus record collections; the four mandatory exhaustion fields (blockedAt,
progress, missing, tried); scoped failure evidence; remote-proof fields for
flags; never read or write blackboard files directly (and the hook will
block it); death is final — never argue for or attempt revival.

### 13.4 Run directory layout (workspace)

```text
<worktree>/.ctf/<runID>/
  forest.json
  activity.jsonl                              # F11 durable run activity journal
  main/status.json                            # F11 latest main-agent runtime state
  main/sessions/**/*.jsonl                    # main AgentHarness session
  trees/<rootAgentID>/blackboard.json
  trees/<rootAgentID>/agents/<agentID>.json
  trees/<rootAgentID>/sessions/**/*.jsonl     # tree AgentHarness sessions
  writeup.md
  exploit/  mirror/  source/  local-lab/
```

The JSONL store chooses the encoded-cwd and timestamp portions of session
paths; callers must discover session files recursively and must not assume a
literal `<agentID>.jsonl` filename. `activity.jsonl` and `main/status.json`
are added by F11 (§13.10). They are orchestrator-owned projections, never
agent-writable files.

### 13.5 Prompt Architecture

Three layers, kept strictly separate: **system prompts are behavior rules,
turn prompts are per-turn state, skills are reusable tradecraft** (§13.7).
All prompt text is written in English — security methodology corpora and
tool output are English-centric — while repo docs and comments follow the
project's own conventions.

**Layer 1 — role system prompt.** One per role (`main`, `tree`, `verify`,
`writeup`), generated by the harness `systemPrompt` function so per-agent
values (agentID, lineage, scope) interpolate into every turn snapshot. The
tree-agent skeleton:

```text
You are agent {agentID} in a CTF solving tree. You own exactly one step
of one attack chain.

## Protocol
- You receive a blackboard projection each turn; you never read or write
  blackboard files (tool policy blocks it).
- Ideation is FORWARD-ONLY: ideas must be next steps strictly downstream
  of your own step, never alternatives parallel to your step or any
  ancestor's.
- End every turn with exactly one submit_turn_result call:
  action = executed | decomposed | exhausted | flag.
- Decompose EARLY, by default: two or more independent follow-ups after
  recon become child ideas, not a serial checklist. Never file exhaustion
  in the same turn you propose ideas — proposing one means you are not
  exhausted.

## Evidence discipline
- Report only what you actually observed: quote command and raw output.
- Never claim success without remote evidence; placeholder/local flags
  do not count.
- A tool or network failure is not a failure of the idea — say which.

## Tools doctrine
- One-shot, non-interactive commands only. Listeners run backgrounded
  with output redirected to a file, then poll the file.
- Split long scans into chunks; redirect large output to files and read
  pages.
- Every command must target the confirmed scope: {scope}.

## Death honesty
- When stuck, file exhaustion with blockedAt / progress / missing /
  tried — all four, concretely. Death is final; never argue revival.
```

The main-agent system prompt covers seed generation (the §2.1 diversity
rules, priorities, expected observations), the patrol digest format, and
its scheduling-only decision space (§3.1); verify/writeup prompts mirror
the §8 contracts.

**Layer 2 — turn prompt**, rendered per turn by `prompts.ts`: the §4.3
projection, one of four turn templates (task / refill question / wake /
revival-resume), remaining budgets (depth, ideas), and the loadable-skill
index (§13.7).

**Layer 3 — doctrine** (embedded in the system prompt): methodology
cadence (recon → enumerate → hypothesize → exploit → prove), observation
over hypothesis, every claim carries evidence refs.

**Explicit anti-patterns** (forbidden in the contract; this list kills
most live-run failure modes): plan-only turns with no tool calls;
unevidenced success claims; re-treading dead ground (the dead list is
provided); sideways ideas; solo-grinding a checklist of independent
follow-ups instead of decomposing; fabricated tool output; out-of-scope
targets; ending a turn without `submit_turn_result`.

**F10 contract revisions (completed):** every turn template states the
agent's step string verbatim (`copy VERBATIM into parentStep` — a live run
lost 6/6 ideas to an agent-ID-prefixed `parentStep`); the submit contract
will say that rejected entries come back with per-entry reasons and may be
corrected and resubmitted within the same turn, up to 3 submits (§14.30);
and a turn-time discipline will ask agents to chunk long work and submit
partial results early rather than lose the turn to the timeout (§14.32).

### 13.6 Tool Strategy

**The environment is the toolchain.** Individual security tools are not
wrapped as TS tools; they are invoked through `bash` inside a curated
attack image.

- **Attack image**: `muteki-worker:latest` — the locally maintained Kali
  Rolling worker image. Verified inventory: nmap, ffuf, gobuster, sqlmap,
  nikto, hydra, john/hashcat, pwntools, impacket, gdb, checksec, binwalk,
  exiftool, foremost, msfconsole, openvpn, proxychains4, responder, plus
  node 24 + npm. The repo ships only a thin `Dockerfile.attack`
  derivative — `FROM muteki-worker:latest`, installs `ze-agent` globally,
  sets `WORKDIR /workspace` and `ENTRYPOINT ["ze-agent"]`. The derivative
  is required: the base image's own `runtime-agent` entrypoint
  reverse-connects to its control plane and must be replaced, not reused.
  For live targets the whole `ze-agent` binary runs inside it (§17).
  Toolchain upgrades are base-image pulls. One vendored exception:
  **wsrx** (WebSocketReflectorX CLI, pinned release + build-time sha256
  verification, `scripts/fetch-wsrx.sh`) — the tunnel client for
  WebSocket-reflector targets (F9, §14.28).
- **WebSocket-reflector targets**: when the primary target is a `ws://` or
  `wss://` URL (traffic-reflection platforms hand these out; every
  WebSocket connection is a fresh TCP stream into the internal service),
  the run starts a `wsrx connect <url>` child bound to an ephemeral
  loopback port and rewrites the scope's primary target to
  `http://127.0.0.1:<port>` before the engine starts (§14.28). Agents
  attack a plain HTTP endpoint; the wsrx child is run infrastructure and
  dies with the run's abort tree.
- **Base tools**: harness `bash` / `read` / `write` / `edit`.
- **Engine custom tools**:
  - `submit_turn_result` — the turn-output contract (§14.12);
  - `load_skill(name)` — returns one skill's body on demand (§13.7);
  - `save_artifact(relpath, content)` — optional; writes into the run
    directory's `exploit/ mirror/ source/ local-lab/` categories under
    `safeArtifactPath` validation.
- **Role scoping** via `activeToolNames`: verify sessions read-only;
  recon agents without write/edit.
- **Policy hooks** (`tool_call`, per tree-agent harness):
  - `.ctf/` path deny (§14.4);
  - **scope enforcement** — the intake-confirmed scope (domains, IPs,
    CIDRs) becomes an allowlist; host literals parsed from bash commands
    are matched against it and out-of-scope commands are blocked. This is
    the compliance gate for live targets;
  - a small dangerous-command denylist as backstop (the container already
    limits blast radius).
- **Operational constraints** (enforced via prompts and runner config, not
  code): one-shot non-interactive commands; listeners backgrounded to
  files and polled; chunked scans; large output redirected to files and
  paged; network failure ≠ idea failure (§5.5).

### 13.7 Skill System

**Principle: a two-layer tradecraft library.** `ze-agent` ships a bundled
base of skills embedded into its build artifacts, and the user layers
their own tradecraft on top at `~/.ze-agent/skills/`. A same-named user
skill overrides the bundled one.

- **Separation of layers**: prompts = behavior rules; the blackboard =
  case facts; skills = reusable tradecraft.
- **Locations**: `~/.ze-agent/skills/` is the user-authored increment.
  `packages/ze-agent/skills-bundled/` is the bundled base (currently
  `ctf-web` + `re-unicorn-emulation`). The package also ships
  `skills/README.md` — the format guide plus one commented template
  `SKILL.md` — for writing your own.
- **Embedding**: `bun compile` binaries cannot read loose files
  (`import.meta.url` points into the binary's virtual filesystem), so
  `scripts/build-skills.mjs` compiles every file under `skills-bundled/`
  into the generated, committed `src/ctf/skills-embedded.ts`
  (`EMBEDDED_SKILLS: Record<relativePath, content>`) on every
  `npm run build`. The compiled binary and the Docker image are therefore
  self-contained — no skill volume mounts needed.
- **Runtime materialization**: `load_skill` and relative skill attachments
  need real on-disk paths, so `discoverSkills` first materializes the
  embedded base to the cache directory `~/.ze-agent/skills-bundled/`
  (`syncBundledSkills`, a full overwrite — a cache, not user data; stale
  files from older versions cannot linger).
- **Merge**: pi's `loadSourcedSkills` does not dedupe across sources, so
  `discoverSkills` loads bundled first and user second and resolves
  same-named skills by name — the user wins. Diagnostics from both tiers
  are passed through with their source tag.
- **Format** (pi-native): one directory per skill containing `SKILL.md`;
  frontmatter `name` (must match the directory), `description`, optional
  `disable-model-invocation`; the body carries the checklist, tool-command
  cheatsheet (matching the attack image), payload examples, "what looks
  promising" criteria, and known dead ends; attachments (wordlists,
  cheatsheets) live beside `SKILL.md` and are referenced relatively.
- **Loading**: `loadSourcedSkills` into harness `resources`; the system
  prompt lists only `name` + `description` (progressive disclosure);
  agents pull a body on demand via the `load_skill` tool — unloaded
  skills cost no context.
- **Engine integration**: the main agent loads relevant skills by target
  type during seed generation; decomposed ideas may name skills, which
  the child's turn prompt then lists as loadable; the projection records
  already-loaded skills to avoid reloads.

### 13.8 Web Control Plane (F6)

An embedded HTTP + SSE server **inside the `ze-agent` process** — not a
separate control-plane process (there is one local engine; a split control
plane only buys file-watching latency and an IPC problem). In the F6
baseline every byte it serves already exists — the forest manifest,
per-tree blackboards, per-agent JSONL sessions, and the §14.22 event bus —
so the web layer is a pure projection. F11 deliberately adds one
orchestrator-owned durable projection, `activity.jsonl`, because an
in-memory-only event bus cannot explain a long-running or restarted agent
(§13.10).

- **Observation**: forest overview (per-tree alive/dead, running agents,
  record counts, budget gauges); tree detail (the agent/idea tree graph —
  the `t<tree>/a<seq>` hierarchy is a natural tree layout — plus the
  blackboard record feed with death attributions); per-agent transcripts
  rendered from the JSONL session; run-artifact and writeup browser.
- **Control (full scope)** — every action goes through the exact same
  entry as its CLI equivalent; the browser is just another input device
  and the engine stays the only writer:
  - **revive** — a button on dead-idea cards → `reviveIdea` (§5.6);
  - **abort run** — the root `AbortController` (§7);
  - **intake confirm** — the scope-confirmation step (§19.6) can be
    answered in the browser instead of the terminal;
  - **budget adjustment** — re-applies `config.ts` resolution; the engine
    admits on the next spawn decision (§9);
  - **manual wake** — the same wake path the patrol uses (§7), flagged
    "manual" in the event log.
- **API sketch**:
  ```text
  GET  /api/runs                                   list .ctf/ runs
  GET  /api/runs/:id/forest                        forest summary
  GET  /api/runs/:id/trees/:root                   full tree blackboard
  GET  /api/runs/:id/trees/:root/agents/:aid/transcript
  GET  /api/runs/:id/events                        SSE live feed
  POST /api/runs/:id/revive      { recordID, reason }
  POST /api/runs/:id/abort
  POST /api/runs/:id/intake/confirm | /budgets | /wake { agentID }
  ```
- **Frontend**: a small SPA served by the embedded server (esbuild bundle,
  no heavy framework): runs list → forest overview → tree detail → agent
  transcript.
- **Security**: binds `127.0.0.1` by default; binding anything else
  requires an explicit flag plus a bearer token — this plane can drive an
  attack engine.
- **Discipline**: read paths never mutate; the only write paths are the
  control actions above; no direct file edits from the browser.
- **Upgrade path**: the resident supervisor and full product frontend are
  F7 (§13.9); splitting further into remote workers (muteki-style) stays a
  v2 candidate (§20.3) and requires no API changes.

### 13.9 Web UI: Supervisor and Full Frontend (F7)

F6's embedded server is tied to one run's process lifetime: it can observe
and control, but it cannot exist before a run does. F7 turns the web layer
into the product: a **resident supervisor process** (`ze-agent --serve`)
that hosts the frontend plus **N in-process engines** — `Engine`,
`AgentRunner`, `BlackboardStore`, and `MainAgent` are classes and are
simply instantiated per run. There is no IPC and no worker protocol; all
engines in the supervisor share one `Models` registry. The F6 single-run
posture (`--target`, `--web`) keeps working unchanged.

- **Why in-process, not daemon+workers**: every F6 contract (the
  `ActiveRun` controls, `BrowserIntake`, the SSE bus) is reused as-is; a
  worker protocol buys nothing until runs must live on other hosts. That
  split (muteki-style remote workers) stays a v2 candidate (§20.3) and
  needs no API changes.
- **Run manager** (`src/ctf/web/supervisor.ts`): the run registry —
  create, list, stop. Runs launch from the **launch wizard**, not the chat
  intake: a form (target, extra scope, constraints, budget overrides,
  role-model overrides) validated by the same parsers the intake uses,
  confirmed, then `BlackboardStore.createRun` + `engine.runForest` in the
  background. The wizard *is* the collect → confirm; the chat intake
  remains for the CLI posture and for §14.17's empty-seed question, which
  surfaces in the run's console.
- **Global concurrency cap**: `maxConcurrentRuns` (default 2). Engine
  budgets are per-run; without a supervisor-level gate, N runs would each
  claim `maxConcurrentAgents` LLM turns and overrun the provider quota.
  Launches beyond the cap are refused with the reason.
- **Settings**: `GET/PUT /api/settings` reads and rewrites `ze-agent.json`
  through `parseZeAgentConfig` (invalid documents rejected with the full
  problem list; writes are atomic temp+rename with a `.bak` kept).
  `GET /api/skills[/:name]` lists the user library and returns bodies.
- **Auth**: the F6 rule, now for the whole supervisor API — loopback is
  open to the local user; any other bind requires an explicit host flag
  plus a ≥16-char bearer token.
- **Frontend** (`src/ctf/web/ui/`, componentized, esbuild only): the
  lobby plus the per-run workspace —
  - **Runs** (lobby): every run with its lifecycle status, search, the
    run-slot usage (`maxConcurrentRuns`), and the intake banner;
  - **Settings**: model/API (`model`, `baseUrl`, `credentials`, the role
    models), budgets, `webPort` — the token field is an explicit
    keep/replace/remove tri-state;
  - **Launch**: the wizard → `POST /api/runs` → navigate to the new run's
    console; the slot usage is shown before submission;
  - **Run workspace**: a hero status band (lifecycle, flag, snapshot
    metrics, node-budget gauge, abort) over four tabs — **Console** (the
    live event stream, an input line accepting `revive`/`wake` commands,
    any pending intake/askUser question rendered as an answerable form),
    **Forest** (tree cards, leftover seeds, manual wake, live budget
    editor, danger zone), **Events** (the full filterable activity
    timeline), **Artifacts** (grouped browser with a markdown writeup
    viewer and downloads);
  - **Tree detail**: the agent/idea hierarchy (agent state and idea
    status labeled separately) plus the structured blackboard feed with
    per-kind rendering, death attribution, and explicit revival;
  - **Agent transcript**: the meta card plus the JSONL session rendered
    as a conversation (thinking/toolCall/toolResult parts).
  Rendering is patch-based over a shared per-run SSE singleton
  (`ui/lib/sse.js`): events update data regions in place and never
  re-create form controls, so live traffic cannot wipe user input. The
  static file handler serves the bundled `ui-dist/` when built and the
  source module tree otherwise (extension allowlist + containment check).
- **New API surface** (F6 endpoints unchanged):
  ```text
  GET  /api/settings            effective ze-agent.json
  PUT  /api/settings            validate + atomic rewrite
  GET  /api/skills[/:name]      user skill library
  POST /api/runs                launch a run from the wizard → { runID }
  ```
  F6's single `activeRun` becomes a per-run registry; controls address
  their run by `:id` exactly as before.

### 13.10 Agent Observability and Main-Agent Phases (F11)

F11 fixes two related live-run failures. First, the Main Agent already has a
durable session under `main/sessions/`, but the API and all three structural
views model only tree agents. The operator therefore sees an empty forest
while Main is actually waiting on a model or running tools. Second, seed
generation gives Main the full tool set and the shared 600-second turn
timeout. A capable Main can spend the whole turn solving the challenge
serially before it calls `submit_seeds`, leaving no useful work for the
tree. The solution is to make runtime activity a first-class data source and
to split seed generation into a bounded Scout followed by a tool-restricted
Router. Tree agents keep their existing long-running tools and turn budget.

#### 13.10.1 Activity data contract

`src/ctf/activity.ts` owns one normalized record used by Main, tree agents,
the SSE feed, persisted history, and the UI. The record describes observable
runtime state; it is not a blackboard record and has no effect on evidence,
death, scheduling, or flag verification.

```ts
type AgentPhase = "scout" | "route" | "patrol" | "task"

type AgentRuntimeState =
  | "queued"
  | "waiting_model"
  | "thinking"
  | "running_tool"
  | "submitting"
  | "retrying"
  | "idle"
  | "done"
  | "timeout"

interface AgentActivity {
  readonly seq: number                 // monotonic within one run
  readonly ts: number
  readonly runID: string
  readonly agentID: "main" | string
  readonly root?: string               // present for a tree agent
  readonly role: "main" | "tree"
  readonly phase: AgentPhase
  readonly state: AgentRuntimeState
  readonly summary: string
  readonly tool?: {
    readonly name: string
    readonly callId: string
    readonly preview?: string
    readonly startedAt?: number
    readonly elapsedMs?: number
    readonly exitCode?: number
    readonly isError?: boolean
  }
  readonly attempt?: number
  readonly deadlineAt?: number
}

interface WebEvent {
  readonly id: number                  // existing process-local SSE id
  readonly ts: number
  readonly type: string
  readonly message: string
  readonly runID?: string
  readonly activity?: AgentActivity    // optional: old producers stay valid
}
```

`type` and `message` remain mandatory, so old console events, tests, and UI
renderers remain source- and wire-compatible. New activity events use
`type: "agent_activity"`; the human-readable `message` is a fallback for
old clients. `seq`, unlike the process-local SSE `id`, survives a supervisor
restart and is the cursor used by the history endpoint.

An `AgentActivityStore` serializes appends per run and writes each accepted
record as one line to `<run>/activity.jsonl`. On open it reads the last valid
sequence, skips malformed/truncated tail lines with a diagnostic, and
continues at `seq + 1`. It also maintains an in-memory latest-record map by
agent. Every Main transition atomically rewrites `<run>/main/status.json` so
the graph has a cheap Main snapshot even before `forest.json` contains a
tree. For an inactive historical run, a nonterminal last record means
"last observed state", not proof that the agent is still executing; the API
marks the run inactive and the UI labels the timestamp instead of showing a
live pulse.

Activity append is best-effort with respect to solving: a journal write
failure publishes one ordinary error event and disables further persistence
for that run, but it must not abort an agent turn. In-memory publication
continues. `activity.jsonl` is diagnostic state, not the source of truth for
the forest.

#### 13.10.2 Harness-to-activity projection

Both `MainAgent` and `AgentRunner` receive the same injected
`AgentActivitySink`. After constructing a harness, they use the existing
`AgentHarness.subscribe()` lifecycle stream; existing `tool_call` and
`tool_result` policy hooks remain unchanged. The adapter maps only events it
actually observes:

```text
turn dispatched                         queued
before_provider_request                 waiting_model
assistant message starts/updates        thinking
tool_execution_start                    running_tool
tool_execution_update / heartbeat       running_tool (elapsed updated)
submit_seeds / submit_turn_result call  submitting
retry scheduled / salvage prompt        retrying
turn settles without more work          idle
agent/run termination                   done
deadline abort                          timeout
```

Streaming message updates are coalesced (at most one activity update per
second per agent) and tool-output previews are not appended on every chunk.
While a tool is running, a timer emits a heartbeat every 5 seconds with the
same `callId`, `startedAt`, and updated `elapsedMs`, even if the tool prints
nothing and no blackboard record changes. The timer is cleared in
`tool_execution_end`, abort, timeout, and `finally`. This distinction is
critical: "no new blackboard record" means no new durable CTF evidence; it
does not mean the process or sub-agent is idle.

The adapter must not claim access to hidden model reasoning. It may show a
bounded excerpt only from text or `thinking` parts actually returned by the
provider and persisted in the JSONL session. If the provider returns no
thinking part, the state says `thinking` or `waiting_model` without invented
content. Full provider-returned content and full tool results stay in the
authorized transcript/artifact view.

Before an activity reaches disk or SSE, recursively redact object keys
matching `authorization`, `token`, `secret`, `password`, `cookie`, or
`api[_-]?key`, plus bearer-token and credential-assignment patterns in
strings. Then bound every `summary`/`preview` to 2 KiB UTF-8. Activity stores
commands and results only as sanitized previews; it never duplicates full
tool output.

#### 13.10.3 Read API and freshness

F11 adds the following read surfaces while keeping every F6/F7 route:

```text
GET /api/runs/:id/activity?after=<seq>&limit=<n>
    -> { activities, nextSeq, current: { [agentID]: AgentActivity } }
GET /api/runs/:id/agents/:agentID/transcript
    -> unified Main/tree transcript response
GET /api/runs/:id/agents/main/transcript
    -> Main transcript; works before any tree exists
```

The unified transcript resolver special-cases `main` to recursively scan
`main/sessions/`; for a tree agent it locates the owning tree and reuses the
existing JSONL parser. The old
`/trees/:root/agents/:aid/transcript` route delegates to the same function
and remains supported. `GET /forest` is extended with `main` and
`agentActivity` snapshots so Forest and Graph can render in one refresh.
SSE sends each new `agent_activity` event immediately. On page load or SSE
reconnect the client first reads durable activity after its last `seq`, then
subscribes to SSE and de-duplicates by `seq`.

Run-list `updatedAt` becomes the maximum mtime of `forest.json`,
`activity.jsonl`, `main/status.json`, and `writeup.md` (missing files are
ignored). Since every harness transition touches `activity.jsonl`, an
actively thinking or tool-running run no longer appears stale merely because
no blackboard merge occurred.

#### 13.10.4 UI projection

- **Events** renders actor, role, phase, state, tool, elapsed time, and the
  sanitized summary. It has independent filters for Main/Tree and activity
  kind. Existing string-only events still render through the current row.
- **Forest** starts with a persistent Main status strip, followed by every
  current tree agent. A row shows runtime state and last-seen age separately
  from the blackboard/idea state. A long-running tool therefore reads, for
  example, `t2/a4 · running_tool · bash · 02:14`, not "no output".
- **Graph** always has `main` as the top node. Before seed submission it is a
  valid one-node graph. After planting, dashed Main-to-root edges express
  orchestration while the existing solid edges continue to express tree
  lineage. Node subtitles show the latest runtime fact (`Ghidra · 02:14`,
  `waiting model · 18s`) and do not resize nodes.
- Clicking Main opens the unified Main transcript page. The current
  transcript entry renderer is extracted and reused; Main gets role/phase,
  current tool, elapsed time, and session path in its metadata rather than
  tree-only fields such as idea record and lineage.
- Event rows, status strips, and graph nodes use bounded text plus
  `minmax(0, 1fr)`, fixed node dimensions, and overflow wrapping. Desktop
  and mobile views must remain usable with long agent IDs, tool names, and
  summaries.

#### 13.10.5 Bounded Scout and restricted Router

The Main harness still contains Bash, read, write, edit, artifact, and skill
tools: Main must be able to inspect a supplied bundle, identify a binary,
and make bounded probes of an authorized remote target. F11 does not remove
that capability. It changes which tools are active for each Main phase and
adds Main-only budgets:

| Budget                         | Default | Meaning |
| ------------------------------ | ------- | ------- |
| `mainReconTimeoutSec`          | 180     | total wall time for one Scout pass |
| `mainReconMaxToolCalls`        | 12      | maximum Scout tool executions |
| `mainReconCommandTimeoutSec`   | 90      | maximum one Scout Bash execution |
| `mainRouteTimeoutSec`          | 60      | Router prompt/retry timeout |

The controller uses one persistent Main session and changes the harness's
active tools only while it is idle:

```text
Scout:  bash read write edit save_artifact load_skill submit_seeds
  | valid submit_seeds --------------------------------------> Tree Agents
  | timeout / tool cap / clean end without valid seeds
  v
Router: submit_seeds
  | valid submit_seeds --------------------------------------> Tree Agents
  | one strict retry, still submit_seeds-only
  v
existing askUser direction escalation (§14.17)

Patrol: patrol_decision
```

`renderSeedScoutTurn` tells Main to establish challenge shape and collect
only enough evidence to choose diverse starting points; it should submit
early and is not tasked with completing an exploit. All category,
description, optional target, scope, and operator direction from intake stay
in this prompt. A valid Scout `submit_seeds` ends seed generation directly.
If Scout ends without valid seeds, reaches 12 tool calls, or reaches 180
seconds, the controller aborts/waits for the harness to become idle, switches
to `submit_seeds` only, and calls `renderSeedRouteTurn`. Router sees the same
session history and must turn the observed facts into independent,
priority-ordered entrances; it cannot perform another probe.

The Scout counter is enforced in hooks, not only in prompt text. When the
last allowed nonterminal tool result settles, the hook terminates the Scout
turn through the harness's terminate patch — the result is persisted first —
and the controller advances to Router. The Main Bash tool is wrapped so an
absent or excessive requested timeout is clamped to
`min(mainReconCommandTimeoutSec, Scout time remaining)`; a command can never
outlive the Scout deadline. The phase timer is an orchestrator-side
`abort()` backstop as well as a model stream timeout.

Before every Main prompt the controller calls `setActiveTools()` with the
phase allowlist and records the transition. In particular, the strict Router
retry does not restore Bash/read/write/edit, and every patrol turn exposes
only `patrol_decision`. Mid-run user steering that requests new seeds starts
a fresh bounded Scout pass in the same persistent session. Tree-agent
`activeToolNames` and `agentTurnTimeoutSec` are untouched, so reverse
engineering, fuzzing, compilation, and other long tree work remain possible.

## 14. Implementation Decisions and Known Problems

1. **Persistent multi-turn agents.** Solved by `AgentHarness`: one
   `prompt()` per turn, context accumulates in the harness session. The
   scheduler must serialize turns per agent — a second `prompt()` while one
   is in flight throws `busy`; this is a feature (one agent, one turn) and
   the scheduler treats it as the per-agent mutex.
2. **Blackboard integrity with mutable status.** Content immutability plus
   two controlled mutations (`killIdea` by the orchestrator, `reviveIdea` by
   user action) is enforced by having the store expose no other write path.
   The orchestrator is the only process writing files, serialized in-process
   through the merge queue, so no file locking is needed in v1. Atomicity is
   write-temp + rename; on Windows/9p filesystems where rename semantics
   differ, fall back to direct write with flush (spiked in P0). The fallback
   is not atomic against a mid-write kill, so on Windows every save first
   copies the previous good generation to `<path>.bak` and every load falls
   back to it on a parse failure — a torn main document recovers the last
   good generation instead of failing the run.
3. **Exhaustion honesty.** The four-field format is mandatory and validated;
   the `missing` field is what makes the parent's refill answer productive
   instead of a guess. No status flip ever happens without a valid
   exhaustion payload.
4. **Blackboard files are visible in the workspace.** Deliberate
   (user-inspectable state). Isolation is enforced at three levels:
   projections never contain other trees, prompts forbid looking, and the
   `tool_call` hook in every tree-agent harness denies read/write/bash
   access to any path containing `/.ctf/` (main-agent and terminal harnesses
   are exempt). This hook layer is cheap in pi and is v1, not future
   hardening.
5. **Patrol scheduling.** Plain async loop with abort-aware sleep; patrol
   ticks only schedule turns and never block agent execution. Interruption
   propagates through the engine's root `AbortController`.
6. **Context growth.** Lineage projections follow the §4.3 caps; tree-wide
   sections are count-capped; cross-tree content never appears. Agents on
   very long chains can additionally be compacted with the harness's
   `compact()` when per-turn usage shows context pressure.
7. **Budget admission.** Spawn-time checks against depth, per-tree, total,
   and concurrency budgets. Refused ideas remain on the blackboard as
   untried so the final report can surface them.
8. **Cross-tree duplication.** Accepted as the cost of isolation; mitigated
   only at seed generation time by the main agent's own dedup and priority
   ordering.
9. **Flag race.** A gate-passed flag record no longer wins by itself — the
   §6 gate is stage one of a two-stage gate (F12): the candidate joins the
   run's persistent operator queue (`Forest.pendingFlags`, mirrored into
   `forest.json`) and the forest KEEPS RUNNING, so other agents may submit
   further candidates. Stage two is the human operator: `confirmFlag`
   (CLI `flag accept <recordID>`, web `POST .../flags/accept`, or the
   console-tab confirmation panel) sets the flag, halts scheduling, and
   aborts the harnesses (their JSONL sessions stay on disk);
   `rejectFlag` moves the candidate to `Forest.rejectedFlags` — the same
   string never pends again — and wakes the author with the operator's
   reason so the chain keeps working. While the queue is non-empty every
   finish path is refused: the run owes the operator a decision and never
   ends on its own. Gate failures are emitted as visible events naming the
   failed check (they were silently ignored before F12). F13/F14 generalize
   the queue to multi-flag challenges: with `flagCount` > 1 slots live in a
   PER-TREE namespace (uniqueness is `(tree, slot)` — F14) — a confirmation
   fills exactly one slot in the candidate's tree (`Forest.flagSlots`,
   mirrored into `forest.json`) and scheduling continues; the halt fires
   only when every tree's slots are confirmed and the operator queue is
   drained, and a slot-less accept in multi-slot mode is refused with the
   open slots named. A finish by exhaustion notes per-tree occupancy
   (`flag slots by tree: <root> N/M, ...`). F14 adds two steering loops: a
   gate-passed candidate auto-wakes its author to push deeper (the flag is
   a milestone, not the end), and the claimed attack surface — confirmed
   and pending candidates with their soft context
   (`target`/`port`/`service`/`vuln`) — renders into the patrol digest, the
   multi-slot tree-agent task/wake turns, and the Scout prompt, so no role
   re-treads earned ground. F16 deduplicates by VALUE: a candidate whose
   string is already confirmed (any tree, any slot) or already queued is
   auto-passed at the gate (no queue entry, no gate failure, no rejection,
   no continuation wake — single-slot mode dedups too), and a declaration
   landing on an already-confirmed slot no longer fails the gate — the
   candidate queues with its declaration and the operator picks an open
   slot at confirm time (`confirmFlag` unchanged: argument ?? declared
   slot; an occupied target errors with the tree's open slots named); only
   an illegal slot name still fails the gate.
   F20 closes the "spotted but never submitted" gap: the engine scans every
   newly merged claim/observation/tool-evidence record for flag-shaped
   strings (`tree/flag-sighting.ts`). The matcher is never a hardcoded
   prefix — the §6.1 scope template wins when set, otherwise the generic
   `WORD{...}` brace shape — and placeholder vocabulary is filtered by the
   same `isLocalPlaceholderFlag` the gate uses. A sighting is MARKED when
   the template matched, the brace prefix itself is flag vocabulary
   (`LILCTF{...}`, `FLAG{...}`), or flag talk surrounds the match; marked
   sightings are synthesized into a §6 observation+flag record pair
   (carrying the tool command when the carrier is tool-evidence) that the
   deterministic gate evaluates in the same turn — a pass queues the
   candidate for the operator with no agent involvement. A gate failure or
   a BARE sighting (shape only, nothing marks it as a flag) steers the
   tree with an engine-authored direction (`seededAt` preset, so the main
   agent's reseeding pass ignores it) telling the agent to submit formally
   with a solutionProof — the agent, who can judge the challenge context,
   stays the arbiter of what IS the flag, which keeps shape-only false
   positives out of the operator queue. Candidates already known (records,
   queue, rejections, slots, the same batch, or an existing direction) are
   never re-raised, and at most two sightings are filed per turn.
   F21 derives an empty launch target from the challenge description
   (`deriveTargetFromDescription`: first absolute URL, else first
   host:port) so remote categories get the remote proof standard and the
   §17 scope hook a concrete allowlist; an explicit target always wins,
   and a description with nothing target-shaped stays description-driven.
10. **Crash recovery.** `forest.json` plus per-tree `blackboard.json` plus
    per-agent JSONL sessions are sufficient to rebuild state — agent
    sessions being durable is strictly better than the original spec's
    position. Replay tooling is a follow-up.
11. **Termination.** The forest ends on: verified flag; or all trees dead
    and the main agent declines to plant more; or total budget exhaustion.
    Every path produces a writeup.
12. **Turn mechanics.** A worker turn is one `prompt()` call = a full
    agentic loop (tools may run) that must end with exactly one
    `submit_turn_result` tool call. The tool's TypeBox schema **is** the
    output contract: `action: "executed" | "decomposed" | "exhausted" |
    "flag"` plus the record collections (observations, claims, ideas,
    exhaustion, remoteExploit). The orchestrator captures the call's
    `details` in the `tool_result` hook and returns `terminate: true`. A
    turn that ends without the tool call is a parse failure → §14.14.
13. **Merge serialization.** All blackboard mutations (record merges,
    status flips, revivals) go through a single async queue drained
    sequentially, so concurrent agent completions never race a tree
    document.
14. **Infrastructure-failure handling.** On provider/parse/timeout failure
    (§5.5) the idea's status is never touched — failure is not exhaustion
    (§5.5) — and the turn is retried up to `maxAgentRespawns`. Retries are
    salvage-first (F10): a turn that ends without `submit_turn_result` on a
    healthy harness gets one nudge prompt before the parse failure is
    declared (§14.31); other failures continue in the SAME harness after a
    best-effort `compact()`, with a resume prompt at half scope (§14.32).
    A fresh harness is created only for the NEXT turn after the turn is
    finally marked `failed` (the failed session is discarded, its file
    kept for forensics). A failed agent's idea stays **alive but
    blocked** — it never flips status, it is highlighted in the patrol
    digest, and the main agent may wake or leave it, until
    `consecutiveFailures` reaches `maxConsecutiveAgentFailures` and the
    wake circuit opens (§14.33); budget exhaustion eventually closes the
    run. Blocked ideas are listed in the writeup.
15. **Turn timeout.** `agentTurnTimeoutSec` (default 600s) per turn,
    enforced via `streamOptions.timeoutMs` with an orchestrator-side
    `abort()` backstop; a timeout is an execution failure handled by item
    14, never evidence about the idea.
16. **Budget-stop semantics.** Budgets are enforced by admission control
    (§9): when a budget is reached, new spawns and plantings are refused
    and refused ideas stay untried on the blackboard. In-flight turns are
    **not** cancelled — the forest winds down naturally to quiescence, and
    the main agent closes the run through §14.11. The writeup explains the
    stop and lists the refused and blocked ideas.
17. **Seed-phase failure.** If the main agent returns no valid seed, it is
    re-asked once with a stricter prompt; if still nothing, the engine
    replies to the user asking for direction instead of starting an empty
    run.
18. **Model selection.** All harnesses inherit the engine's configured
    model by default; precedence is CLI `--model` > `ze-agent.json` > `ZE_*`
    env > built-in defaults. `ze-agent.json` carries the endpoint settings —
    `model` (default for all roles), per-role overrides (`mainModel`,
    `treeModel`, `verifyModel`), `baseUrl`, and credentials (`token` direct
    or `credentials` file path, with `ZE_KIMI_TOKEN` /
    `ZE_KIMI_CREDENTIALS` as env fallbacks). The endpoint's wire protocol is
    chosen by `api` (`"anthropic"` default, Anthropic-messages-compatible;
    `"openai"` for OpenAI chat/completions-compatible third-party endpoints,
    with `ZE_API` as env fallback) — never inferred from the model name, so
    third-party endpoints keep their own bare model ids. All harnesses share
    one `Models` registry.
19. **Revival command path.** `revive <recordID> <reason>` typed in the
    engine's interactive session is intercepted by the input layer before
    prompt dispatch, validated against the record, and applied through
    `reviveIdea`; unknown or alive records are rejected with an explanation.
20. **Fingerprint scope.** Idea dedup compares against every idea record on
    the tree, alive or dead; identical re-proposals of dead ground are
    rejected (revival is the user's channel for re-treading).
21. **Refill accounting.** `TreeAgent.refills` counts refill questions
    asked for its idea; when `refills >= maxRefillsPerIdea` and all child
    ideas are dead, the idea flips without another question.
22. **Progress display.** The run posts console progress updates: per-tree
    alive/dead status, running agents, records merged this round, refill
    questions asked, budget usage, and the latest verified/blocked
    highlights. The same event bus feeds the embedded web control plane
    (§13.8, F6); the pi-tui dashboard idea is dropped in its favor.
23. **Structured-output enforcement.** The `submit_turn_result` tool is the
    only accepted output channel in v1. Rationale: schema-validated at the
    tool boundary, immune to prose drift, and captured out-of-band via the
    hook rather than parsed from text. If live runs show models struggling
    to call the tool, a text-parse fallback can be added behind a config
    flag.
24. **No built-in sandbox.** pi executes tools with the launching user's
    permissions. The engine confines itself: orchestrator writes only under
    `.ctf/<runID>/` (checked by `safeArtifactPath`), agent file access under
    `.ctf/` is hook-denied, and for live targets the whole binary should run
    in a container (§17).
25. **Hard-wall escalation.** A pure function over the forest (same family
    as `stalledTrees`) computes the wall signature: all live trees' newest
    independently evidenced facts share one environmental blocker class —
    `target-unreachable` (connect/TLS failures on baseline probes), `uniform-error`
    (byte-identical or size-identical 5xx across ≥ N distinct paths and
    methods), or `global-waf` (WAF/IDC pages on Host variations).
    When the signal trips, the engine pauses the scheduler (in-flight turns
    finish; nothing new is dispatched) and asks the user via the run's
    `askUser` channel: `continue` (snooze this signature for the run),
    free-text steering (handled as §14.26/§14.27, then resume), or `abort`
    (the §14.11 user-abort termination). The detector never kills ideas and
    never fabricates a
    verdict — it only escalates; the run's outcome stays flag / all-dead /
    user-abort. Escalation fires at most once per wall signature per run.
    Rationale: the run-2 autopsy showed the engine can verify a dead-end
    target rigorously and still burn the whole budget, because no component
    owned "tell the operator now".
26. **Free-text steering input.** The console input layer (and the web
    console's `console/input` route, which feeds the same stream) gains a
    third accept class beside `revive` and `quit`: any non-command line is
    user steering, not an error. The line is wrapped as a `direction` record
    and handed to the engine's steering entry; the "unrecognized input"
    reply is dropped. A pending §14.17 question still consumes the next
    line before command dispatch (unchanged). Steering never targets a tree
    agent
    directly — per-agent prompting stays impossible by design; the
    blackboard is the delivery medium (§14.27).
27. **User-direction broadcast.** Steering is delivered as data, not as
    point-to-point messages: the orchestrator merges one `direction` record
    (author `"user"`) into every live tree's blackboard and into the main
    agent's digest state. Tree agents see it in their next projection
    (§4.3.5, capped, labeled as guidance); the main agent sees it on its
    next patrol turn and is additionally asked to re-seed with the direction
    as steering text (the §14.17 `direction` option, reused mid-run). No
    agent is interrupted mid-turn, no new message bus exists, and dead trees
    stay archived — revival (§5.6) remains the only way back. The run
    console and the web UI both echo the accepted direction so the operator
    gets an acknowledgement.
28. **WebSocket-reflector targets (wsrx tunnel).** A `ws(s)://` primary
    target (traffic-reflection platforms: each WebSocket connection is one
    fresh TCP stream into the internal service) cannot be attacked by
    HTTP-speaking tree agents directly, so `executeRun` fronts it with a
    `wsrx connect <url> --host 127.0.0.1 --port <ephemeral>` child before
    the engine stack is assembled, and rewrites the enforced scope to the
    loopback endpoint (`scopeViaTunnel`): the original URL survives as a
    constraint line ("never kill the wsrx process") and the remote host is
    deliberately NOT added to the allowlist — only the wsrx child talks to
    it. Readiness is a loopback TCP poll (the client binds before it ever
    dials); spawn failure, early exit, or a missing binary abort the run
    with an install hint, and the child's pipes are drained continuously
    (one log line per tunneled connection — an undrained pipe would block
    the tunnel mid-run). The child hooks the run's abort tree, so quit /
    Ctrl+C / supervisor abort all kill it. Known limitation: scope
    enforcement is host-granular, so a tunneled run puts all of loopback in
    scope — acceptable inside the dedicated attack container, noted for
    bare-binary use.
29. **Same-payload ideas block the exhaustion flip.** A turn may carry a
    new idea and an exhaustion report in one `submit_turn_result` (the
    normalizer collects every collection regardless of `action`). The
    exhaustion path in `applyOutcome` therefore treats any live,
    same-author idea in the payload as a live child for the
    `childrenDead` guard: the flip is skipped, the exhaustion record is
    dropped by the §5.3 upward rule at merge, and the child is spawned
    normally. Added after a live-run autopsy where the pre-merge guard
    killed a seed with its child spawned-but-never-scheduled, violating
    §5.1 (death is an AND over the subtree).
30. **In-turn rejection feedback (F10, completed).** The former
    `submit_turn_result` tool result is a fixed "turn result recorded" and
    the `tool_result` hook terminates unconditionally, so an agent is never
    told that entries were rejected (a live run lost 6/6 ideas to a
    `parentStep` format slip, repeated identically the next turn). F10
    changes the hook to validate the submission first, using a per-turn
    closure injected by the engine (the pure `normalizeTurnOutput`, called
    for validation only): a clean submission terminates the turn as today;
    any rejection returns a result patch (`{ content, isError: true }`) with
    the per-entry reasons and the turn continues — the agent corrects and
    resubmits, last capture wins. Submits are capped at 3 per turn; the
    third terminates regardless and merges what is valid, bounding a model
    that ignores the feedback.
31. **Missing-submit nudge (F10, completed).** A turn ending without
    `submit_turn_result` while the harness is healthy (`stopReason`
    endTurn) is no longer an instant parse failure: the same harness gets
    one nudge prompt ("call `submit_turn_result` now with what you have,
    empty collections allowed"). Only a second empty ending is the §14.14
    parse failure. Live evidence: several 3–8-minute turns died this way
    with all work discarded, although one extra prompt would have saved
    them.
32. **Salvage continuation instead of fresh-harness respawn (F10,
    completed; revises §14.14).** Within a turn's retry budget
    (`maxAgentRespawns`), failure retries (timeout, provider error, parse
    failure) keep the SAME harness: after the abort the harness is idle,
    so a best-effort `compact()` (errors swallowed, including "Nothing to
    compact") is followed by a resume prompt — continue from the compacted
    session and scope the attempt to half the remaining budget, submitting
    partial results early. The fresh-harness respawn remains the
    cross-turn path only (after the turn is finally marked failed), so
    in-turn work accumulates instead of resetting — the zombie loop
    (timeout → context zeroed → redo → timeout) observed live is broken at
    its root. Cross-turn restarts stay fresh to bound context growth.
33. **Retry circuit breaker (F10, completed).** `TreeAgent` gains a
    persisted `consecutiveFailures` counter (defaulted on load for old
    runs). Failure outcomes increment it, a records outcome resets it. At
    `maxConsecutiveAgentFailures` (new budget, default 3) the agent is left
    `failed` and goes dormant: excluded from `wakeTarget` suggestions,
    patrol/main-agent wakes for it are refused with a `circuit open` log,
    and the digest lists it separately as blocked so the main agent plants
    instead of re-waking. The idea stays alive-but-blocked (§14.14 death
    honesty unchanged) and user revival (§5.6) is unaffected. Motivated by
    a live run where a failed agent was woken into the same failure 10+
    times, burning all concurrency.
34. **Main is a first-class observable agent (F11, planned).** Main already
    has a persistent `AgentHarness` and JSONL session, so representing it
    only as incidental console strings is a projection bug. F11 assigns it
    the stable identity `agentID: "main"`, persists its latest runtime state
    in `main/status.json`, exposes its transcript through the same resolver
    used by tree agents, and places it above tree roots in Forest/Graph. Main
    does not become a tree member and never receives a blackboard idea
    record; this is an observation-model change, not a forest-semantics
    change.
35. **Runtime activity is separate from CTF evidence (F11, planned).**
    `activity.jsonl` records model waits, provider-returned text/thinking
    excerpts, tool lifecycle, heartbeats, retries, submissions, and
    deadlines. It never enters `mergeRecords`, never keeps an idea alive,
    and never proves a claim or flag. Conversely, blackboard silence is not
    used to infer process silence. This separation makes a sub-agent running
    a quiet 10-minute tool visible without weakening evidence discipline.
    Only content actually returned by AgentHarness is shown; no hidden
    reasoning is synthesized. All activity previews are redacted and
    bounded per §13.10.2.
36. **Durable history plus compatible live events (F11, planned).** The
    existing `WebEvent { id, ts, type, message, runID? }` remains valid and
    the 500-entry in-memory buffer remains a live-delivery optimization. New
    events optionally carry `activity`; the authoritative diagnostic history
    is the append-only run-scoped `activity.jsonl` with its own monotonic
    `seq`. The UI hydrates from disk and then follows SSE. Persistence errors
    degrade observability and surface an error event, but never fail the CTF
    run.
37. **Main capability is phase-bounded, not globally weakened (F11,
    implemented).** Seed generation becomes Scout → Router. Scout retains the
    full reconnaissance tools required for Web/Pwn/RE/Crypto/Misc intake but
    is bounded by wall time, tool calls, and per-command time. Router reuses
    Scout's session and can call only `submit_seeds`; patrol can call only
    `patrol_decision`. These allowlists are enforced with
    `AgentHarness.setActiveTools()` before each prompt plus hook-side budget
    counters, because a prompt-only "stop investigating" rule did not stop
    the observed 600-second serial-solving run. Tree agents retain the full
    turn budget and tools.
38. **Operator shutdown command path (F15, implemented).** `kill <agentID>`
    — CLI input line, web console input, `POST /api/runs/:id/kill`, or the
    forest-page shutdown form — kills one agent and its whole descendant
    subtree: in-flight turns are aborted (`AgentRunner.shutdown`) and queued
    turns dropped, then the ideas flip dead leaf-first through `killIdea`
    (reason "operator shutdown"), which flips every subtree agent's state
    and, at the root, the tree with its seed idea (§5.4). The childrenDead
    guard makes post-order the only legal flip order. Two landing guards
    keep a turn settling after the kill from undoing it: the failure paths
    land the agent `dead` instead of flipping it back to `failed`, and a
    post-kill decompose spawns nothing (the ideas stay on the blackboard
    untried). Revival (§5.6, §14.19) remains the per-record way back — the
    cascade never deletes anything.

## 15. Design Decisions Resolved

- engine placement: `packages/ze-agent/src/ctf/`, fork of `coding-agent`;
- runtime: tree agents, main agent, and terminal sessions all on
  `AgentHarness`; `packages/agent` and `packages/ai` never edited;
- run storage: `<worktree>/.ctf/<runID>/` in the workspace, including
  per-agent JSONL session files;
- isolation: projection + prompt rules + `tool_call` hook deny on `.ctf/`,
  all v1;
- structured output: terminating `submit_turn_result` tool only, no text
  fallback in v1;
- revival: explicit user action only, per-record, never cascading;
- wake target: the stalled chain's deepest live agent with untried ideas,
  root as fallback;
- refill questioning: capped by `maxRefillsPerIdea` (default 2);
- seed overflow: seeds carry priority, top `maxTrees` win, leftovers kept
  for later planting;
- concurrency: async pool at `maxConcurrentAgents`, per-agent serialization
  via harness `busy` semantics;
- async model: plain async/await + `AbortController`, no Effect;
- user steering: broadcast `direction` blackboard records plus a main-agent
  re-seed, never point-to-point agent messaging (F8, §14.26–27);
- dead-end targets: deterministic hard-wall detection with user escalation,
  never silent budget burn (F8, §14.25).
- runtime observability: durable, redacted activity is separate from CTF
  evidence; Main is a first-class display/API identity (F11, §13.10);
- Main delegation: a fully equipped but bounded Scout feeds a same-session,
  submit-only Router; patrol is decision-only and tree budgets are unchanged
  (F11, §14.37).

Remaining tuning (values, prompt wording, display format) is
implementation-time work, not design-blocking.

## 16. Milestones

### P0: Spikes (before F0)

Small, time-boxed verification tasks:

1. **Structured-output turn spike** — build one `AgentHarness` with a
   `submit_turn_result` tool; run two turns on the same harness (multi-turn
   confirmed) and two harnesses concurrently; capture `details` via the
   `tool_result` hook and confirm `terminate: true` ends the turn. Go/no-go
   for the turn contract (§14.12).
2. **Workspace FS spike** — write-temp + rename under the workspace
   (Windows/9p mounts in play); confirm atomic-save durability for
   `blackboard.json`. Fallback: direct write with flush.
3. **API surface inventory** — pin the exact pi exports the engine will
   import (`AgentHarness`, session stores, harness tool factories, `Models`
   construction, TypeBox) into a single `src/ctf/pi.ts` re-export module, so
   `packages/agent` internals stay untouched and upstream drift surfaces in
   one file.

### F0: Fork skeleton

**Status: completed.** (`packages/ze-agent` exists with the renamed boot
path and `src/ctf/` scaffolded.)

Copy `packages/coding-agent` → `packages/ze-agent`; rename package, binary,
`APP_NAME`, agent dir; keep upstream remote; repo build and existing tests
green; the new binary boots to a stub intake prompt. Exit: `ze-agent --help`
shows CTF flags; nothing references pi's user config dir.

### F1: Core tree algebra

**Status: completed.** (`packages/ze-agent/src/ctf/tree/` + `test/ctf/tree/`.)

`src/ctf/tree/` with the §10 types and pure functions; unit tests for
percolation AND semantics, refill caps, forward-only validation, mandatory
exhaustion fields, dedup (alive and dead), projection isolation, status-flip
and user-revival integrity, flag proof, path confinement. Exit: tree module
tests green, typecheck green.

### F2: Store, intake, engine skeleton

**Status: completed.** (`blackboard.ts`, `config.ts`, `skills.ts`, the
collect → confirm → run intake, `skills/` scaffold, `test/ctf/` — 38 tests.
Windows notes: blackboard saves use direct-write-with-flush per the P0.2
outcome; user-skill discovery normalizes paths to `/` outside
`packages/agent` because pi's loader assumes POSIX separators.)

`blackboard.ts` (round-trip + confinement tests), `config.ts`, intake state
machine in the boot path, run-directory creation; skills scaffold
(`skills/README.md` format guide + one commented template — content is
user-authored, §13.7). Exit: store tests green; confirming scope creates
the run directory and a zero-tree `forest.json`; a user skill dropped into
`~/.ze-agent/skills/` is discovered.

### F3: Tree execution

**Status: completed.** (`prompts.ts`, `output.ts`, `agent-runner.ts`,
`engine.ts`, `Dockerfile.attack` — 35 tests; live smoke via
`scripts/smoke-f3-live.ts` PASS on the Kimi endpoint; derived image built
and verified: ze-agent runs in-container, nmap/ffuf/sqlmap present — nmap
needs `--cap-add NET_RAW NET_ADMIN`, entrypoint cleared for F6.)

`prompts.ts` (three-layer prompt system, §13.5), `output.ts`,
`agent-runner.ts` (incl. `load_skill` and the scope-enforcement hook,
§13.6); percolation driver; scheduler with concurrency pool; minimal seed
flow running to quiescence (no patrol yet); attack-image `Dockerfile`
(§13.6). Exit: engine tests green — decomposition spawns, exhaustion flips
after a "none" refill, cap forces the flip, forward-only rejection, budget
refusal, respawn preserves status, `.ctf/` hook deny, out-of-scope command
blocked, `load_skill` returns a user-authored skill body, missing
`submit_turn_result` counts as parse failure.

### F4: Main agent loop

**Status: completed.** (`main-agent.ts`, the `runForest` patrol loop in
`engine.ts`, `run.ts` — 34 new tests: seed truncation, stall targeting,
planting, archiving, revival accept/reject, ask-user-on-empty-seeds,
cancel-during-patrol. `Tree.archived` and `Forest.leftoverSeeds` extend the
run record; `wakeTarget` joins `stalledTrees` in the tree module; the CLI
boots intake → engine, with `revive` intercepted in the input layer and live
models wired from ZE_*/SPIKE_* env until the F5 config pass.)

`main-agent.ts`: seed generation with priority truncation, patrol loop, stall
detection and wake targeting, leftover-seed planting, tree archiving, revival
command interception. Exit: tests green — stall targeting, planting, revival
accept/reject, priority truncation, seed-phase failure path.

### F5: Terminal, configuration, polish

**Status: completed.** Live smoke (real model, Kimi coding endpoint) against a
picoCTF-style local lab (loopback Docker box; `robots.txt` → hidden ping
diagnostics console → command injection → `/flag.txt`): the forest decomposed
(recon + injection trees, child agent on the winning lineage), extracted the
flag via the remote target, passed the deterministic flag gate, and closed
`run ended: flag` with `terminal verdict: remote-verified`; writeup archived
under `.ctf/run-20260803-072104-vrxg/`. The smoke surfaced two real defects, both
fixed and covered by the re-run: live auth pinned the OAuth token at startup
(long runs died on token rotation — `run.ts` now re-resolves per request), and
the verify session emitted an out-of-vocabulary verdict (`accepted`) that the
gate rejected as an invalid structured result (`prompts.ts` now pins the
verdict vocabulary; `terminal.ts` constrains `submit_verification.verdict` to
the three literals at the tool boundary).

Verify/writeup sessions, flag gate, unresolved report (blocked ideas,
refused ideas, revivals listed); budgets plumbed to CLI + config file;
progress display; full regression; live smoke against a local lab challenge
(e.g. DVWA / a picoCTF-style box) with artifacts inspected; then incremental
strip of coding-agent residue. Exit: all suites green; one archived
end-to-end run.

### F6: Web control plane

**Status: completed.** Live smoke: a full lab run driven through the embedded
control plane exactly along the exit sequence — browser intake (scope,
constraints, and the confirm all answered through `POST /api/intake/confirm`),
watch (`/api/runs`, `/api/runs/:id/forest`, and the live SSE feed), revive
(dead idea `t1/r11` revived via `POST /api/runs/:id/revive`; the record
returned to `alive` and the owner was woken), abort (`POST
/api/runs/:id/abort` → `run ended: aborted`, unresolved writeup archived under
`.ctf/run-20260803-072607-g5up/`). The target was a deliberately unwinnable
dead-ends lab (loopback Docker) so ideas exhausted and died, giving the plane
a genuine dead record to revive.

Embedded HTTP+SSE server (§13.8): runs list, forest overview, tree detail,
agent transcripts, SSE live feed; control actions — revive, abort, browser
intake confirm, budget adjustment, manual wake — all through the existing
engine entries. Exit: a full lab run driven from the browser
(confirm → watch → revive → abort); regression green.

### F7: Web UI — supervisor and full frontend

**Status: completed.** Live acceptance from a cold `ze-agent --serve` (real
model, picoCTF-style dead-ends lab on loopback Docker): settings configured
through `PUT /api/settings` (round-trip verified; invalid documents rejected
with the full problem list); two lab runs launched from the wizard (`POST
/api/runs`); a third launch refused at the `maxConcurrentRuns=2` cap with the
reason; the run console watched over REST + SSE; a dead idea (`t1/r1`)
revived from the console input line (back to `alive`, owner woken); an idle
agent woken from the input line; the run aborted from the input line
(`end: "aborted"`). Regression: ze-agent suite 247/247, repo `tsgo
--noEmit` clean, biome clean.

Resident supervisor (`ze-agent --serve`) hosting N in-process engines plus
the four-view frontend (§13.9): settings CRUD, launch wizard, per-run
console with command input, the F6 forest views; the `maxConcurrentRuns`
gate (default 2); the F6 auth rule. Exit: from a cold start with only
`ze-agent --serve` — configure settings in the browser, launch a lab run
from the wizard, watch the console, revive and wake from the input line,
abort the run, and confirm a third concurrent launch is refused at the
cap; regression green.

### F8: User-in-the-loop — hard-wall escalation and live steering

**Status: planned.** Motivated by the two live-run autopsies: run 1 won on
a PHP LFI chain while two trees starved; run 2 verified a dead-end target
(byte-identical global 500, persistent, pre-broken) rigorously and still
burned the whole budget because no component owned "tell the operator
now", and the operator had no channel to feed context mid-run other than
reviving dead records.

Scope: (a) the §14.25 hard-wall detector — a pure forest-level function
that trips on `target-unreachable` / `uniform-error` / `global-waf`
signatures and escalates through `askUser` (continue / steer / abort),
once per signature per run; (b) §14.26 free-text steering — non-command
console and web-console input becomes a steering submission instead of an
error; (c) §14.27 direction broadcast — the steering text is merged as a
`direction` record into every live tree's blackboard and the main agent's
digest, appears in projections per §4.3.5, and drives a main-agent re-seed
with the direction as steering text. Explicitly out of scope: per-agent
direct prompting, mid-turn interruption of running agents, and any
auto-kill/auto-verdict from the detector.

Exit: the dead-end lab gains a wall mode (a `ze-ctf-lab-hard` variant or
flag serving byte-identical 500s on every route) — against it the engine
escalates before budget exhaustion, the operator answers "steer" with a
hint, the hint lands as a `direction` record on every live tree's
blackboard, the main agent plants new seeds reflecting it, and tree agents
quote the direction in their next turns; free text typed mid-run in both
the CLI console and the web console is accepted and echoed; "abort" at the
escalation prompt ends the run cleanly. Negative controls: against the
standard dead-end lab (varied 200/403/404 dead ends) no escalation fires
and trees die naturally as before; against the winnable lab the run still
wins with no false positive. Regression green.

### F9: WebSocket-reflector targets — wsrx tunnel

**Status: completed.** Some platforms (e.g. XDSEC-style traffic
reflection) hand out `wss://host/api/traffic/<token>?port=80` targets —
every WebSocket connection is a fresh TCP stream into the internal
service. Tree agents speak HTTP, so the run converts first: a `wsrx`
(WebSocketReflectorX, pinned 0.5.17 musl build, sha256-verified at image
build time) child binds an ephemeral loopback listener and relays each
accepted TCP connection into a fresh WebSocket dial; the enforced scope is
rewritten to `http://127.0.0.1:<port>` before the engine starts.

Verified: `tunnel.ts` unit tests (scheme detection, scope rewrite keeps
the remote host out of the allowlist, listener readiness, close/abort
lifecycle, early-exit and missing-binary errors) 9/9; ze-agent suite
264/264; repo `tsgo --noEmit` clean; the attack image rebuild carries
`wsrx --version` on PATH.

Scope: `src/ctf/tunnel.ts` (`isWebSocketTarget`, `startWsrxTunnel`,
`scopeViaTunnel`), the `executeRun` integration in `run.ts`, the
`Dockerfile.attack` wsrx layer plus `scripts/fetch-wsrx.sh`. Exit: a
`wss://` target given on the CLI or in the web wizard starts the tunnel,
prints the mapping, attacks the loopback endpoint, and kills the wsrx
child on run end / abort; a missing wsrx binary aborts the run with an
install hint before any model call.

### F10: Turn robustness — self-healing turns and the retry circuit breaker

**Status: completed (2026-08-04).** Motivated by the live-run autopsy of
`run-20260804-115858-0684`: three model-layer failure modes burned all
concurrency — turns ending without `submit_turn_result` (parse failure,
full loss, fresh-harness restart), 600s timeouts whose fresh-harness
respawn discarded the accumulated recon (the timeout → redo → timeout
zombie loop), and silent idea rejections (6/6 ideas lost to a
`parentStep` format slip the agent was never told about, repeated
identically the next turn). With F9's prompts fixed, the remaining
failures are contractual, not behavioral — so F10 hardens the contract
itself.

Scope: (a) §14.30 in-turn rejection feedback — the `submit_turn_result`
hook validates before terminating and returns per-entry rejection reasons
to the agent, which corrects and resubmits within the same turn (≤ 3
submits); (b) §14.31 missing-submit nudge — a healthy harness that ends
its turn without submitting gets one nudge prompt before the parse
failure is declared; (c) §14.32 salvage continuation — failure retries
keep the same harness (best-effort `compact()` + resume prompt at
half scope) instead of discarding the session; the fresh-harness respawn
becomes cross-turn only; (d) §14.33 retry circuit breaker —
`consecutiveFailures` per agent, dormant at `maxConsecutiveAgentFailures`
(default 3): excluded from wake suggestions, wakes refused with a
`circuit open` log, digest lists it as blocked; (e) §13.5 contract
precision — the verbatim step string for `parentStep` in every turn
template, the resubmit-aware submit semantics, and the turn-time
discipline (chunk long work, submit partial results early).

Exit: new engine/runner tests green (rejection feedback with correction,
the 3-submit cap, the nudge path, salvage continuation reusing one
harness with no `-r1` session, circuit-breaker exclusion and reset, the
verbatim step string in turn prompts); full suite, tsgo, biome clean;
binary and attack image rebuilt. Live comparison on a lab or wss target:
no parentStep-class rejections left uncorrected, parse failures drop
materially, a timed-out attempt continues from its compacted session, and
three consecutive failures surface `circuit open` instead of an endless
wake loop.

### F11: Agent observability and bounded Main-Agent reconnaissance

**Status: planned.** Motivated by the Docker live run in which the browser
appeared motionless while Main or a sub-agent was still executing. The
current plane exposes tree blackboards and process-local console strings,
but not Main's existing `main/sessions/**/*.jsonl` transcript, model waits,
tool start/end, or quiet long-command progress. Seed generation also gives
Main every tool for the whole shared 600-second timeout, allowing it to do a
tree's work before delegation. §13.10 and §14.34–37 define the correction.

Scope: (a) a redacted, bounded `AgentActivity` contract emitted from
AgentHarness lifecycle events by both `MainAgent` and `AgentRunner`; (b) the
durable `<run>/activity.jsonl` journal plus `<run>/main/status.json`, with SSE
remaining backward-compatible; (c) Main as a first-class node and transcript
in Events, Forest, and Graph, plus actual runtime state/elapsed tool time for
every tree agent; (d) run freshness derived from activity as well as
`forest.json`; (e) Main seed generation split into a fully equipped but
bounded Scout and a same-session, `submit_seeds`-only Router; (f) patrol
restricted to `patrol_decision`. The work changes no blackboard/death
semantics and does not synthesize model reasoning.

Exit: from a newly launched run, before any tree exists, the Graph contains
the Main node and clicking it opens the live/persisted transcript. Events
show `waiting_model`, provider-returned thinking/text when present, tool
start, a heartbeat with increasing elapsed time, bounded/redacted result,
submission, and completion for Main and tree agents. Forest shows a quiet
long-running sub-agent as running rather than idle; history remains visible
after a supervisor restart. In a forced non-submitting seed run, Scout stops
at 180 seconds or 12 calls, Router inherits the session and can only submit
seeds, its strict retry still cannot call reconnaissance tools, and patrol
cannot call them either. A tree agent can still run a long RE/Pwn tool under
`agentTurnTimeoutSec`. Focused tests, full suite, tsgo, Biome, build,
desktop/mobile browser smoke, and a Docker live run are green.

### F12: Operator-confirmed flags and a verification chain that re-runs proofs

**Status: implemented.** Motivated by a live run in which a wrong flag passed
the deterministic gate (record-shape self-consistency only), instantly halted
the whole forest, and the read-only verify agent then stamped it
`local-verified` without being able to re-run anything. §6/§14.9 redefine
acceptance as a two-stage gate — deterministic gate, then human operator —
and turn terminal verification into an actual reproduction.

Scope: (a) `Forest.pendingFlags`/`rejectedFlags` persisted in `forest.json`;
a gate-passed candidate pends instead of halting, gate failures emit named
events, and a once-rejected candidate string never pends again; (b)
`Engine.confirmFlag` (sets the flag, halts, terminal phase) and
`Engine.rejectFlag` (records the reason, wakes the author with it); a
non-empty queue blocks every finish path; (c) CLI `flag` / `flag accept` /
`flag reject`, web `GET /api/runs/:id/flags` + `POST .../flags/accept` +
`POST .../flags/reject`, and a console-tab confirmation panel (5s poll +
SSE refresh); (d) the optional per-challenge flag template
(`--flag-template`, scope file, launch wizard) enforced as an anchored
full-match at the gate and stated in the tree-agent, Scout, and verify
prompts; (e) the verify role gains `bash` through the same §13.6 scope gate
and its prompt requires re-running the proof command — record-shape
self-consistency is `unresolved`; tree-agent evidence discipline requires
`save_artifact`-persisted proof and verbatim output quotes; (f) run timing —
`Forest.startedAt` (stamped by `createRun`) and `Forest.finishedAt` (stamped
once in `runForest`'s finally, covering flag/finished/aborted) persist in
`forest.json` and surface through the runs API (a runID-timestamp fallback
covers pre-F12 runs), the web list/detail headers (locally ticking
elapsed), and the CLI start/end lines.

Exit: covered by focused tests (gate template anchoring, pending/confirm/
reject/re-pend, finish barrier, console parsing, API endpoints) plus the
full suite and tsgo.

### F13: Multi-flag challenges — operator-confirmed flag slots

**Status: implemented.** Pentest-style engagements award several
independent flags (one per machine or service); F12's single-flag halt
ended such runs on the first confirmation. §6/§14.9 generalize acceptance
into per-slot confirmation: the run ends when every slot is
operator-confirmed, not when the first flag lands.

Scope: (a) `Scope.flagCount` (1–32, default 1) via CLI `--flag-count`, the
scope file, and the launch wizard — which also gains a `pentest` category
(pre-fills 3 slots) whose scope block carries a pentest playbook line
(recon first, multi-target discipline, one flag per machine/service); (b)
`Forest.flagSlots` persisted in `forest.json`; a solutionProof's optional
`slot` field names its target `flag1..flagN`, a confirmation fills exactly
one slot and the run continues, only the last open slot halts into the
terminal phase, and a slot-less accept in multi-slot mode is refused with
the open slots named; (c) CLI `flag accept <recordID> [slot]` with the
`flag` list leading with slot occupancy, web `GET /flags` (now carrying
`flagCount` and `slots`) and `POST .../flags/accept` accepting an optional
slot, the console tab's slot grid and per-candidate slot pills, and the
workspace hero's `slots N/M` progress; (d) the scope block in every prompt
(tree agent, Scout/Router, verify), the tree-agent skeleton, the verify
prompt's per-slot `slotResults`, and the main-agent forest digest all state
slot occupancy when `flagCount` > 1.

Exit: covered by focused tests (slot confirm/refuse, manifest round-trip,
console parsing and rendering, API endpoints) plus the full suite and tsgo.

### F14: Pentest depth — per-tree slots, continuation, claimed surface

**Status: implemented.** F13's global slot namespace under-drove pentest
engagements: one tree's confirmed `flag2` blocked every other tree's
`flag2`, nothing pushed a successful agent deeper, and no role could see
which host:port/vuln was already earned. F14 turns multi-flag mode into a
campaign loop.

Engine: slots live in a per-tree namespace (uniqueness `(tree, slot)`; a
confirmation fills the candidate's own tree, rival candidates for the same
(tree, slot) are superseded out of the queue); a gate-passed candidate
schedules a continuation wake for its author ("Milestone, not the end —
keep going deeper": privilege escalation, root flags, lateral recon, the
host's remaining services); solutionProof records, pending candidates, and
confirmed slots carry soft context (`target`/`port`/`service`/`vuln`) end
to end; and the patrol digest leads with per-tree slot occupancy plus a
claimed-attack-surface section so the main agent steers away from earned
ground. Single-slot runs are byte-identical to F13.

Prompts: pentest tree agents carry the full playbook (own your host:port,
submit with slot + context for dedup, milestone-not-end, whoami →
privilege-escalation child → root flag, lateral targets owned by the parent's
own child agents (in-tree, filling the tree's slots), decompose every direction); the Scout's pentest doctrine seeds
one tree per confirmed service port (`nmap -sV` inside the hard bounds,
seed titles `host:port service`, priority by exploitability, the whole
`maxTrees` budget when the ports justify it); and the claimed attack
surface rides every multi-slot task/wake turn and the Scout turn. The
launch wizard pre-fills the pentest budgets (`maxTrees` 6 / `maxDepth` 6 /
concurrency 4, editable).

Surface: the CLI `flag` list and the console tab group slot occupancy per
tree with per-slot context; `GET /flags` additionally returns the tree
list; pending candidates show their context on both.

Exit: covered by focused tests (per-tree confirm/supersede, continuation
wake, context plumbing, playbook/Scout/claimed prompts, console and API
rendering) plus the full suite (362 tests) and tsgo.

### F15: Operator shutdown — targeted agent kill with subtree cascade

**Status: implemented.** The operator could revive dead ground (§5.6) but
could not stop a live branch: a tree agent grinding a dead end kept its
budget until exhaustion or a global abort. F15 adds the targeted kill
(§14.38).

Engine: `killAgent(agentID)` collects the agent's subtree pre-order, aborts
in-flight turns (`AgentRunner.shutdown`, the single-agent variant of the
§14.16 shutdown-all) and drops queued turns, then flips the ideas dead
leaf-first through `killIdea` (reason "operator shutdown") — the
childrenDead guard makes post-order the only legal order, and killing the
root kills the seed idea and the tree with it (§5.4). Two landing guards
keep a turn settling after the kill from resurrecting the branch: the
failure paths land `dead` instead of `failed`, and a post-kill decompose
spawns no children (the proposed ideas stay on the blackboard untried
instead of growing agents under a dead branch).

Surface: CLI `kill <agentID>` beside revive/flag; web console input line and
`POST /api/runs/:id/kill`; a shutdown form with a confirmation dialog beside
the forest-page wake form; a `kill` event on the bus (event feed meta, SSE
vocabulary, tree-page refresh all wired). Revival (§5.6) brings any killed
record back individually — the cascade never deletes.

Exit: covered by focused tests (mid-tree cascade, root kill, queued-turn
drop, running-abort landing, spawn guard, error surface, revive-after-kill,
CLI parse/dispatch, API route, supervisor console drive) plus the full suite
(the current package test suite) and tsgo.

### F16: Flag value dedup + operator slot choice

**Status: implemented.** A live pentest run showed five trees all landing
the same Shiro flag value — the value filled five trees' `flag1` slots and
the queue saw the same string again and again. F16 deduplicates by VALUE
and frees the slot declaration from gate duty.

Gate: a candidate whose string matches any confirmed slot (any tree, any
slot) or any queued candidate is auto-passed — no queue entry, no gate
failure, no rejection, no continuation wake (single-slot mode dedups
against the queue too); a declaration landing on an already-confirmed slot
no longer fails the gate — the candidate queues with its declaration;
only an illegal slot name (outside `flag1..flagN`) still fails.
`confirmFlag` is unchanged (target = argument ?? declared slot; an
occupied target errors with the tree's open slots named), so the operator
picks the slot at confirm time: the console's accept dialog now always
offers the choice in multi-slot mode (the tree's open slots listed,
default = declared slot when open else the first open one), and the CLI
help notes that an occupied declaration requires naming an open slot.

### F17: Forest layout hygiene — exclusive seeds, replant checks, scratch dirs

**Status: implemented.** The same run scattered 50+ unowned scratch files
across the workspace root and planted five trees onto one port. F17
governs the forest's layout, on both axes.

Seed exclusivity: the Scout turn and the main-agent system prompt now
require pairwise mutually exclusive seeds (one per host:port; a second on
the same port only for a genuinely different vulnerability class or path
family), one seed for a single-service target (alternative angles fold
into its prompt/rationale), and priority ordered strictly by dependency
(connectivity > service enumeration > exploitation > post-exploitation).
The patrol decision prompt adds the replant constraint: a leftover seed is
checked against the claimed attack surface and the live trees' territory
before planting — overlapping ground is never planted.

Scratch directories: every agent/role gets `<runDir>/work/<id>` (`t1/a0` →
`work/t1-a0`; the Scout `work/scout`, verify `work/verify`), created
idempotently at harness creation and re-ensured by the engine every turn;
the tree-agent, Scout and verify system prompts name the directory and
forbid loose files in the workspace root (proof artifacts still go through
save_artifact).

Exit: covered by focused tests (value dedup vs pending/confirmed, both
modes, occupied-slot queueing + operator reassignment, exclusivity/replant
prompt text, workDir prompt lines + directory creation) plus the full
suite and tsgo.

## 17. Safety Constraints

- Only user-provided paths and authorized CTF targets; generated ideas may
  not invent new targets. Agent commands are checked against the confirmed
  target scope at the `tool_call` hook; out-of-scope targets are blocked
  (§13.6).
- pi has **no built-in sandbox**: tools run with the launching user's
  permissions. For live targets, run the whole `ze-agent` binary inside a
  container (Docker profile shipped with the repo), mounting only the
  workspace.
- Run files confined to `<worktree>/.ctf/<runID>/` with `safeArtifactPath`
  validation on every artifact write.
- Agent output is untrusted: validated and normalized field by field; no
  command is executed merely because another agent's record listed it.
- The terminal verify agent's bash (F12: it re-runs proof commands) passes
  the identical `tool_call` scope gate as every tree agent — reproduction
  never widens the authorized scope.
- Agents never read or write blackboard files directly — prompt rule plus
  `tool_call` hook enforcement.
- Local placeholder flags are rejected as final results.
- Revival is reserved to explicit user action.
- The main agent's global digest is the only cross-tree information flow.

## 18. Test Plan

### Tree module (`packages/ze-agent/src/ctf/tree/` tests)

- an idea stays alive while any child idea is alive;
- `killIdea` requires all children dead and fills `death` with references;
- the refill cap suppresses further questions and forces the flip;
- upward exhaustion report rejected while the author's idea is alive;
- a valid exhaustion report doubles as a "no new idea" answer;
- seed idea `dead` makes `treeDead` true;
- `reviveIdea` restores `alive`, keeps `death` history, never cascades, and
  un-archives the tree when applied to the seed idea;
- ideas with `parentStep` other than the author's own step are rejected;
- exhaustion reports missing any of blockedAt/progress/missing/tried are
  rejected;
- duplicate idea fingerprints rejected per tree (alive or dead), allowed
  across trees;
- projection contains own lineage and tree evidence, never other trees;
- no store API edits or deletes record content;
- `verifiedRemoteFlag` accepts a fully evidenced remote flag and rejects
  local-only/placeholder/mismatched candidates;
- `safeArtifactPath` rejects escapes outside the run directory.

### Engine (`packages/ze-agent/test/ctf/`)

- output normalization rejects malformed entries without dropping valid
  output;
- a turn ending without `submit_turn_result` is a parse failure and follows
  the §14.14 respawn path;
- budget admission refuses spawns beyond depth/tree/total/concurrency caps;
- refill prompt is issued at most `maxRefillsPerIdea` times per idea;
- seed overflow keeps the top-priority `maxTrees` seeds;
- respawned agents retry the same idea without touching its status;
- the `tool_call` hook blocks tree-agent access to `.ctf/` paths;
- the scope-enforcement hook blocks tree-agent commands targeting
  out-of-scope hosts (§13.6);
- `load_skill` returns the requested user skill body and leaves other
  skills unloaded;
- verified flag record ends the forest and triggers the terminal phase;
- all-dead forest produces the unresolved writeup with per-tree digests;
- revival command applies `reviveIdea` and rejects unknown/alive records;
- `hardWallSignal` trips per blocker class only when every live tree's
  newest verified evidence matches (dead trees ignored), requires the
  ≥ N-probe threshold for `uniform-error`, and escalates at most once per
  signature per run (F8, §14.25);
- free-text console input routes to steering while a pending §14.17
  question still consumes the next line first (F8, §14.26);
- `direction` records merge into live trees only, never satisfy claims or
  flag proofs, and appear in projections capped and labeled as guidance
  (F8, §14.27);
- `isWebSocketTarget` accepts ws/wss schemes only; `scopeViaTunnel`
  rewrites the primary target to the loopback endpoint, keeps the remote
  URL as a constraint, and never widens the allowlist (F9, §14.28);
- `startWsrxTunnel` reports the loopback URL once the stub listener is up,
  closes on `close()` and on the abort signal, and rejects with the stderr
  tail / install hint on early exit or a missing binary (F9, §14.28);
- a same-turn "exhausted + new idea" payload does not flip the parent: the
  new idea counts as a live child for the death guard, the exhaustion
  record is skipped by the upward rule, and the child is spawned (§14.29);
- a rejected `submit_turn_result` does not terminate the turn: the agent
  sees the per-entry reasons, corrects, and resubmits; the third submit
  terminates regardless and merges what is valid (F10, §14.30);
- a turn ending without `submit_turn_result` on a healthy harness gets
  exactly one nudge prompt before the parse failure is declared (F10,
  §14.31);
- a timed-out attempt continues in the SAME harness (no `-r1` session),
  with `compact()` attempted and the resume prompt scoping the retry to
  half the budget (F10, §14.32);
- `consecutiveFailures` increments on failure outcomes and resets on a
  records outcome; at the cap the agent is excluded from `wakeTarget`,
  wakes for it are refused with `circuit open`, and a later success
  restores wake eligibility (F10, §14.33);
- every tree-agent turn template carries the agent's step string verbatim
  for `parentStep` (F10, §13.5);
- run files confined to the workspace run directory.

### F11 observability and Main-phase tests

**Activity/store unit tests** (`activity.test.ts`, `events.test.ts`):

- `AgentActivityStore` assigns monotonically increasing run-scoped `seq`
  values, serializes concurrent appends, resumes after restart, and ignores a
  malformed/truncated final JSONL line with a diagnostic;
- latest-by-agent projection distinguishes `main` and tree agents with the
  same lifecycle sequence, and a historical inactive run labels a
  nonterminal record as last-observed rather than live;
- structured redaction removes nested credential keys, bearer tokens,
  cookies, and credential assignments before truncation; summaries and tool
  previews are at most 2 KiB UTF-8;
- `WebEventBus` accepts both the old string-only event shape and an
  `agent_activity` event; old history/filter behavior remains green;
- an activity-store write failure emits one error and disables durable
  appends without rejecting the active turn or recursively emitting errors.

**Harness projection tests** (`agent-activity.test.ts`, runner/Main tests):

- `before_provider_request`, returned assistant content, tool start/update/
  end, retry, settle, and timeout produce the state transitions in
  §13.10.2 for both roles;
- a long silent fake tool produces 5-second heartbeats whose `elapsedMs`
  increases without a blackboard write; its timer is gone after completion,
  abort, and timeout (fake timers, no real wait);
- only provider-returned text/`thinking` parts appear in summaries; when no
  such part exists the adapter emits state only and does not invent a
  reasoning summary;
- repeated streaming chunks are coalesced and full tool output is absent
  from `activity.jsonl` while the JSONL transcript still contains it;
- submission and timeout activities carry attempt/phase/deadline metadata,
  and one agent's events cannot overwrite another agent's current state.

**API/UI tests** (`web.test.ts` plus browser smoke):

- `GET /api/runs/:id/agents/main/transcript` works after Main's first session
  write and before `forest.json` contains any tree; the unified tree-agent
  route and legacy tree-scoped route return equivalent transcript data;
- activity pagination is ordered, honors `after`/`limit`, de-duplicates
  durable bootstrap plus SSE by `seq`, and survives constructing a new web
  server over the same run directory;
- `GET /forest` returns Main and latest-agent activity, and run-list
  `updatedAt` advances on Main/tree activity even when `forest.json` mtime
  does not change;
- Events renders old string-only rows and structured rows; actor/role/state
  filters compose correctly and long previews wrap instead of changing the
  page width;
- Forest always shows Main, displays all active agents and current tool
  elapsed time separately from idea status, and continues to update from
  heartbeat events without blackboard refreshes;
- Graph renders a clickable Main-only graph before seeds, adds dashed
  Main-to-root edges after planting, keeps solid lineage edges, and clicking
  Main opens its transcript; graph pan/zoom position is not reset on every
  heartbeat;
- Playwright screenshots at desktop and mobile widths show no overlap or
  horizontal page overflow in Events, Forest, Graph, or Main transcript.

**Main convergence tests** (`main-agent.test.ts`, `prompts.test.ts`, engine
integration):

- Scout exposes exactly `bash/read/write/edit/save_artifact/load_skill/
  submit_seeds`; it can inspect local files and make an authorized remote
  probe, proving F11 did not globally remove Main's tools;
- Scout stops and transitions to Router at `mainReconTimeoutSec` or
  `mainReconMaxToolCalls`, including a silent tool at the deadline; both
  paths emit a budget-exhaustion/phase-transition activity;
- Main Bash calls with no timeout or an excessive timeout are clamped to the
  lesser of `mainReconCommandTimeoutSec` and remaining Scout time;
- a valid Scout `submit_seeds` skips Router; an empty/invalid/end-turn Scout
  keeps the same session and enters Router with only `submit_seeds` active;
- Router can submit valid seeds using observations already in Scout's
  session, cannot call Bash/read/write/edit/save/load, and its one strict
  retry remains submit-only before §14.17 user escalation;
- a later steering re-seed gets a fresh Scout budget without replacing the
  persistent Main session; concurrent Main prompts remain impossible;
- patrol exposes only `patrol_decision`, and switching back from patrol to a
  later Scout occurs only while the harness is idle;
- tree agents retain their existing tools and `agentTurnTimeoutSec`; a fake
  long RE/Pwn command is not cancelled by any Main-only budget.

**F11 live acceptance**:

1. Build the binary and attack image; launch a Docker run from the browser
   with a fixture whose Main uses at least one quiet 20-second command.
2. Before seeds appear, verify Main-only Graph, transcript navigation,
   waiting/tool/heartbeat states, and a changing run-list timestamp.
3. After planting, verify live Main-to-root edges and one tree-agent tool in
   Events/Forest/Graph; restart only the supervisor and verify the durable
   activity history is restored.
4. Run a model/stub that never calls `submit_seeds`; verify the configured
   call/time boundary, same-session Router, submit-only strict retry, and
   user-direction escalation.
5. Inspect `activity.jsonl` for bounded previews/no fixture secret, then run
   the full verification commands below and desktop/mobile browser smoke.

### Verification commands

```bash
cd packages/ze-agent && npx vitest run && npx tsc --noEmit
# repo-wide regression before milestones:
npm test        # exact scripts pinned during F0
```

## 19. Development Path

This section is the working manual: environment setup, per-phase task lists
with concrete files and verification commands, and the order to do them in.
Effort figures are rough solo estimates, not commitments.

### 19.1 Working Rules

- Vertical slices: every phase ends green — focused tests, typecheck,
  biome on touched files, and the phase's exit criteria actually executed,
  not assumed.
- Pure logic lands in `src/ctf/tree/` first and is tested before any engine
  code consumes it.
- The riskiest remaining assumption (the structured-output turn contract,
  §14.12) is spiked before any runner code is written (P0).
- No commits without user sign-off; conventional commit messages when
  approved (`feat(ctf-tree): ...`, `feat(ctf-engine): ...`,
  `test(ctf): ...`). One phase = one feature branch, merged when its exit
  criteria are green.
- `packages/agent` and `packages/ai` are never edited (§13.1 rule 1);
  coding-agent residue is stripped only after the engine runs end-to-end.
- The upstream remote stays configured; fetch it before each phase, merge
  upstream only between phases, never mid-phase.

### 19.2 Development Environment

Prerequisites: Node ≥ 22, npm ≥ 10, Git; bun optional (only for binary
compilation in F5). The FS spike (P0.2) decides the blackboard write
strategy per platform before any store code is written.

One-time setup:

```bash
cd pi-main                 # the fork
npm install                # links all workspaces
npm run build              # builds packages in dependency order
npm test                   # baseline: everything green before touching anything
```

Daily dev loop (from `packages/ze-agent/`):

```bash
npx tsx src/cli.ts --help          # run the binary without building
npx vitest run path/to/test.ts     # focused tests
npx vitest                         # watch mode while iterating
npx biome check --write src/ctf/   # lint + format touched files
```

Repo-wide gates before any milestone exit:

```bash
npx tsgo --noEmit                  # fast native typecheck (repo root)
npm test                           # all workspaces
```

If a type error seems to force a change inside `packages/agent` or
`packages/ai`, stop — there is a hook, option, or wrapper for it (§13.1).

### 19.3 Phase P0: Spikes and Inventory (½–1 day)

Spike code lives in `packages/ze-agent/scripts/` and is either deleted or
promoted to real tests — never shipped.

**P0.1 Structured-output turn spike** (go/no-go for §14.12):

1. Write `scripts/spike-harness.ts` constructing an `AgentHarness` with an
   in-memory session, a real model, the harness `bash` tool, and a
   `submit_turn_result` tool whose TypeBox schema mirrors §14.12 (`action`
   enum + record collections).
2. Register a `tool_result` hook that captures `details` when
   `toolName === "submit_turn_result"` and returns `{ terminate: true }`.
3. Prompt: "probe the target, then report via `submit_turn_result`".
   Verify: the hook fired, `details` validated against the schema, the turn
   ended without trailing prose, and `prompt()` resolved.
4. Prompt the same harness again ("what did you just report?") and confirm
   it remembers turn 1 — multi-turn context confirmed.
5. Run two such harnesses concurrently for a few turns; confirm no
   cross-talk and correct per-harness serialization (no unhandled `busy`
   errors).

Pass: all five checks green. Fail → fall back to a prompt-level JSON
contract with a parse-and-retry loop, and revisit §14.23.

**P0.2 Workspace FS spike**:

1. `scripts/spike-fs.ts`: 1000 iterations of write-temp + rename of a 1 MB
   JSON under a workspace `.ctf/` directory with concurrent readers; repeat
   on any 9p/network mount in play.
2. Any corruption or rename error → adopt direct-write-with-flush in
   `blackboard.ts` and record the decision in §14.2.

**P0.3 API surface inventory**:

1. Write `src/ctf/pi.ts` re-exporting exactly what the engine imports:
   `AgentHarness`, `Session`, `JsonlStore`, `MemoryStore`, the harness
   `bash/read/write/edit` tool factories, `Models`/`Model` construction
   (mirror how `model-registry.ts` builds them), TypeBox `Type`.
2. Rule from here on: engine code imports pi APIs only through `pi.ts` —
   upstream drift surfaces in one file.

Exit: outcomes recorded in the spike files' header comments; fallbacks
chosen; `pi.ts` compiles.

### 19.4 Phase F0: Fork Skeleton (1–2 days)

**Status: completed.** Kept below for reference; do not redo.

1. `cp -r packages/coding-agent packages/ze-agent`; delete its `dist/`,
   `node_modules/`, and any test fixtures embedding the old binary name.
2. Rename, grep-driven, in this order:
   - `package.json`: `name: "ze-agent"`, `bin: { "ze-agent": "dist/cli.js" }`,
     dependencies unchanged;
   - `src/config.ts`: `APP_NAME = "ze-agent"`, user agent dir →
     `~/.ze-agent`, `CONFIG_DIR_NAME` → `.ze-agent`;
   - `src/cli.ts`: `process.title`;
   - self-references: rewrite imports of `@earendil-works/pi-coding-agent`
     inside the new package to relative imports (check `src/` and
     `examples/`);
   - README/banner: display name **澤agent**.
3. Wire the workspace: root `workspaces` already covers `packages/*`; add
   `ze-agent` to the root `build` script chain after `coding-agent`; run
   `npm install` to link.
4. Green baseline: `npm run build` and `npm test` — the copied suite must
   pass under the new name **before any behavior change**.
5. Boot path: parse CTF flags in `src/cli/args.ts` (`--target`,
   `--scope-file`, `--budget key=value`, `--config`); in `src/main.ts` route
   the default invocation to a stub `src/ctf/intake.ts` that prints the
   澤agent banner and "intake (stub)", then exits.
6. Git: `git remote add upstream <pi repo>`; commit the rename baseline as
   one commit; all later work lands as reviewed commits (§19.1).

Exit: `npx tsx src/cli.ts --help` shows CTF flags and the 澤agent banner;
`npm run build` and `npm test` green;
`grep -ri "pi-coding-agent" packages/ze-agent/src` returns nothing.

### 19.5 Phase F1: Core Tree Algebra (2–3 days)

Directory `packages/ze-agent/src/ctf/tree/` — pure TS, no pi imports.
Implement in this order, tests alongside each file:

1. `types.ts` — the §10 types verbatim, plus `Budgets` and
   `DEFAULT_BUDGETS` (§9).
2. `ids.ts` — `agentId(treeSeq, agentSeq)`, `recordId(treeSeq, recordSeq)`,
   parse/validate helpers.
3. `fingerprint.ts` — `normalizeIdeaKey` (NFKC → lowercase → strip
   punctuation → collapse whitespace); test equivalence classes: case,
   spacing, and punctuation variants must collide, different titles must
   not.
4. `merge.ts` — `mergeRecords` with all §10 validations; the largest file
   in this phase.
5. `death.ts` — `childrenDead`, `ideaDead`, `treeDead`, `killIdea`
   (guard: requires `childrenDead`), `reviveIdea` (guard: record must be
   dead).
6. `projection.ts` — `projectionFor` with §4.3 caps; `stalledTrees`.
7. `flag.ts` — `verifiedRemoteFlag`, `isLocalPlaceholderFlag`.
8. `paths.ts` — `safeArtifactPath(runDir, candidate)`.

Exit: the full §18 tree-module test matrix green; `npx tsgo --noEmit`
clean; biome clean on `src/ctf/`.

### 19.6 Phase F2: Store, Intake, Engine Skeleton (~2 days)

**Status: completed.** Exit criteria verified: F2 tests green; confirming a
scope in the CLI creates `<worktree>/.ctf/<runID>/forest.json` on disk; a
skill dropped into `~/.ze-agent/skills/` is discovered and listed.

1. `src/ctf/blackboard.ts` — `BlackboardStore`: `createRun(worktree,
   runID)`, `loadTree` / `saveTree` (atomic per the P0.2 outcome),
   `loadForest` / `saveForest`, and `mutate(fn)` — a promise-chain merge
   queue: every call enqueues, one drain at a time (§14.13).
2. `src/ctf/config.ts` — `Budgets` resolution: CLI flags override
   `ze-agent.json`, which overrides the §9 defaults.
3. `src/ctf/intake.ts` — the intake state machine driving the interactive
   session: `collect` (gather target / scope / constraints in chat) →
   `confirm` (render the scope, require explicit yes) → `run` (create the
   run directory, write a zero-tree `forest.json`, hand control to the
   engine stub).
4. Tests: store round-trip, confinement (`../..` escapes rejected), queue
   serialization under concurrent mutations, intake transitions.
5. Skills scaffold (§13.7): `skills/README.md` format guide plus one
   commented template `SKILL.md`, the bundled base in `skills-bundled/`
   embedded by `scripts/build-skills.mjs`, and two-layer discovery
   (bundled + `~/.ze-agent/skills/`, user wins) via `loadSourcedSkills`.

Exit: F2 tests green; confirming a scope in the CLI creates
`<worktree>/.ctf/<runID>/forest.json` on disk; a skill dropped into
`~/.ze-agent/skills/` is discovered and listed.

### 19.7 Phase F3: Tree Execution (4–6 days, the heart)

**Status: completed.** Exit criteria verified: full §18 engine matrix green
(decomposition spawns, exhaustion flip after a "none" refill, refill-cap
flip, forward-only rejection, budget refusal, respawn preserves status,
`.ctf/` hook deny, out-of-scope command blocked, `load_skill` returns a
user-authored body, missing `submit_turn_result` takes the parse-failure
path); minimal seed flow runs to quiescence offline (scripted models) AND
against the live endpoint (`scripts/smoke-f3-live.ts`); derived attack
image builds and its toolchain verified.

1. `src/ctf/prompts.ts` — the three-layer prompt system (§13.5): role
   system prompts (main / tree / verify / writeup), the four turn
   templates (task / refill / wake / revival-resume), projection
   rendering, doctrine, and the anti-pattern list.
2. `src/ctf/output.ts` — validators and normalizers from raw tool `details`
   to typed record collections (§14.12); reject malformed entries without
   dropping valid ones.
3. `src/ctf/agent-runner.ts`:
   - `createTreeAgentHarness(...)` — session on `JsonlStore` under
     `trees/<root>/sessions/`, `toolContext = { agentID, lineage, runDir }`,
     `activeToolNames` per role, `streamOptions.timeoutMs` from budgets;
   - the `submit_turn_result` tool and `tool_result` capture hook (per
     P0.1);
   - the `tool_call` policy hooks (§13.6): `.ctf/` path deny (§14.4) and
     scope enforcement (out-of-scope hosts blocked);
   - the `load_skill` tool (§13.7) and optional `save_artifact`;
   - `runTurn(agent, kind, prompt)` returning a typed `TurnOutcome`
     (`records` | `parseFailure` | `infraFailure`), the §14.14 respawn
     loop, and a per-turn `AbortController` with the timeout backstop
     (§14.15).
4. `src/ctf/engine.ts` scheduler: priority queue (refill > spawn FIFO >
   wake), a `maxConcurrentAgents` worker pool, per-agent mutex (harness
   `busy` semantics plus an explicit guard).
5. Percolation driver: after every merge, evaluate §5 — refill questions
   (capped), `killIdea`, upward exhaustion, tree death — all decisions via
   the tree module's pure functions.
6. Minimal seed flow: a hand-written seed (main agent not built yet) →
   roots spawn → turns run to quiescence.
7. Attack image (§13.6): thin `Dockerfile.attack` deriving `FROM
   muteki-worker:latest` with the entrypoint replaced by `ze-agent`
   (the base image's `runtime-agent` entrypoint is not reused); smoke —
   an agent `bash` call inside the derivative image runs nmap/ffuf/sqlmap.

Exit: the full §18 engine matrix green — decomposition spawns children,
exhaustion flips after a "none" refill, the refill cap forces the flip,
forward-only rejection, budget refusal, respawn preserves status, `.ctf/`
hook deny verified, an out-of-scope command is blocked by the scope hook,
`load_skill` returns a user-authored skill body, missing
`submit_turn_result` takes the parse-failure path.

### 19.8 Phase F4: Main Agent Loop (3–4 days)

**Status: completed.** Exit criteria verified: the F4 matrix is green (seed
truncation with leftover retention, stall detection and §7 wake targeting,
leftover planting, tree archiving with read-only persistence, revival
accept/reject, ask-user-on-empty-seeds, cancel-during-patrol leak); the full
ctf suite (212 tests) and repo-wide gates pass. Notes: `maxTrees` counts
LIVE trees so a dead tree's slot can be replanted (§11); patrol decisions
are main-agent LLM turns over the §7 digest (submit_seeds / patrol_decision
tools with the same capture mechanics as submit_turn_result); archiving is
`Tree.archived` persisted in the blackboard, cleared only by seed revival.

1. `src/ctf/main-agent.ts` — the main-agent harness and the seed-generation
   prompt; parse and validate seeds (fingerprint dedup, priority,
   `maxTrees` truncation, leftover retention); the §14.17 failure path
   (re-ask once, then ask the user).
2. Patrol loop in `engine.ts`: abort-aware sleep, stall detection via
   `stalledTrees`, wake targeting (§7), turn priority wired into the F3
   scheduler.
3. Leftover-seed planting and tree archiving (blackboard flips read-only).
4. Revival: the interactive input layer intercepts `revive <recordID>
   <reason>` before prompt dispatch; validate → `reviveIdea` → wake the
   owner (§5.6).

Exit: F4 tests green — seed truncation, stall targeting, planting,
archiving, revival accept/reject, ask-user-on-empty-seeds, and a
cancel-during-patrol leak test.

### 19.9 Phase F5: Terminal, Configuration, Polish (3–5 days)

**Status: completed.** Exit criteria verified: the §16 F5 live smoke ran two
end-to-end runs against the picoCTF-style lab — the first surfaced the two
defects recorded in §16/F5 (token pinning, verify verdict vocabulary), the
second closed clean: `run ended: flag`, `terminal verdict: remote-verified`,
writeup and blackboards archived under `.ctf/run-20260803-072104-vrxg/`.
Regression after the fixes: ze-agent suite 230/230, `tsgo --noEmit` clean.

1. Verify and writeup harnesses (read-only tools for verify); the flag
   gate; the unresolved report covering blocked ideas, refused ideas, and
   revivals.
2. Budgets fully plumbed: CLI flags + `ze-agent.json` + per-role model
   overrides (`mainModel`, `treeModel`, `verifyModel`).
3. `src/ctf/progress.ts` — the §14.22 console renderer.
4. Full regression: `npm test`, `tsgo --noEmit`, biome — then the **live
   smoke**: one end-to-end run against a local lab target (DVWA or a
   picoCTF-style VM), artifacts inspected, writeup read by a human.
5. Residue strip (only now, in batches, full regression after each):
   coding-specific prompts and modes, skills, package-manager, unused
   extensions; delete `packages/coding-agent` from the fork once nothing
   references it.
6. Binary packaging: adapt `build:binary` (bun compile) to produce
   `dist/ze-agent`.

Exit: everything green after the strip; one archived end-to-end run under
`.ctf/`; `ze-agent --target <lab>` boots to intake with no coding-agent
remnants.

### 19.10 Phase F6: Web Control Plane (3–5 days)

**Status: completed.** Exit criteria verified: the §16 F6 smoke drove a full
lab run from the control plane — confirm (browser intake), watch (REST + SSE),
revive (`t1/r11` back to `alive`), abort (`run ended: aborted`, writeup
archived). Regression green after the F5 fixes (ze-agent 230/230, `tsgo
--noEmit` clean).

1. `src/ctf/web/server.ts` — the embedded HTTP+SSE server (§13.8): REST
   reads served from engine state and the run directory; the SSE feed
   bridged from the §14.22 event bus; bind `127.0.0.1`, port from
   `ze-agent.json` (`webPort`).
2. `src/ctf/web/api.ts` — the read endpoints plus the five control
   actions, each routed to its existing engine entry (§13.8): revive →
   `reviveIdea`, abort → root `AbortController`, intake confirm → the
   intake state machine, budgets → `config.ts` re-resolution, wake → the
   §7 wake path.
3. `src/ctf/web/ui/` — the SPA (esbuild bundle): runs list, forest
   overview, tree detail graph, agent transcript; dead-idea cards carry
   the revive action.
4. Tests: read endpoints against a fixture run; each control action lands
   through the same path as its CLI equivalent; the SSE stream carries
   merge events; non-localhost bind requires flag + token.

Exit: the §16 F6 criteria — a full lab run driven from the browser
(confirm → watch → revive → abort).

### 19.11 Phase F7: Web UI — Supervisor and Full Frontend (5–8 days)

**Status: completed.** Exit criteria verified: the §16 F7 cold-start
acceptance drove configure → launch → console control (revive + wake from
the input line) → abort → cap refusal, all through the supervisor API the
SPA consumes; the four-view frontend (settings / launch / console / forest)
ships in the same esbuild bundle. Suite: 247/247, tsgo/biome clean.

1. `src/ctf/web/supervisor.ts` — the run manager: wizard payload
   validation (reuse the intake's scope/budget parsers), the run registry
   (create / list / stop, one `AbortController` per run), the
   `maxConcurrentRuns` gate (default 2), abort-all on supervisor shutdown.
2. `src/ctf/web/settings.ts` — `GET/PUT /api/settings` (parse-validated,
   atomic write with `.bak`), `GET /api/skills[/:name]`.
3. `src/ctf/web/server.ts` + `api.ts` — mount the supervisor routes;
   replace F6's single `activeRun` with the per-run registry; every F6
   endpoint stays behavior-identical.
4. `src/ctf/web/ui/` — reorganize into views (`settings`, `launch`,
   `console`, `forest`) with shared components; esbuild bundle unchanged.
5. Tests: wizard validation accepts/rejects; run-cap refusal; settings
   round-trip and invalid rejection; registry isolation between two runs;
   console input reaches `reviveIdea`.

Exit: the §16 F7 criteria — a cold `ze-agent --serve` driving configure →
launch → console control → abort → cap refusal, all from the browser.

### 19.12 Phase F8: User-in-the-Loop — Hard-Wall Escalation and Live Steering (2–3 days)

**Status: implemented.** Spec: §7 (hard-wall escalation), §4.2/§4.3 (the
`direction` record kind and projection rule), §14.25–27. Design drivers
are the two live-run autopsies (§16 F8): a dead-end target must surface to
the operator early, and the operator must be able to feed context mid-run
without reviving records by hand.

1. `src/ctf/hard-wall.ts` — `detectHardWall(forest) -> HardWallState |
   undefined`, a pure function next to `stalledTrees`: per class
   (`target-unreachable`, `uniform-error`, `global-waf`), require that
   every live tree independently attests the same confirmed structured fact, with
   `uniform-error` additionally requiring ≥ N (default 6) distinct
   path/method probes with identical status+size. No LLM anywhere in this
   file.
2. `src/ctf/tree/` record plumbing — accept `kind: "direction"` in the
   record model and `mergeRecords`; direction records are orchestrator-side
   (author `"user"`), skip agent-output validation, are evidence-neutral
   (never satisfy claims or flag proofs), and join projections capped at 4
   newest, labeled as guidance (§4.3.5).
3. `src/ctf/engine.ts` — patrol tick evaluates `hardWallSignal` after the
   stall check; on a trip, pause the scheduler (finish in-flight turns,
   dispatch nothing new) and ask through `askUser`: `continue` (snooze the
   signature for the rest of the run), steering text (→ step 4, then
   resume), or `abort` (the §14.11 user-abort termination). Add `steer(text)`: merge the
   `direction` record into every live tree's blackboard, append it to the
   main agent's digest state, and request a main-agent re-seed with the
   text as the §14.17 `direction` option.
4. `src/ctf/run.ts` + web console — `InteractiveConsole` routes non-command
   lines to `engine.steer()` instead of printing "unrecognized input"; the
   `console/input` route inherits this since it feeds the same stream. Both
   consoles echo the accepted direction and render the escalation prompt
   like the §14.17 empty-seed question.
5. `src/ctf/main-agent.ts` / `prompts.ts` — mid-run re-seed reuses
   `generateSeeds({ direction })`; new seeds go through normal budget
   admission (top-`maxTrees` planting does not apply mid-run — trees are
   already planted; new seeds fill dead trees' slots only after revival,
   or are kept as leftovers).
6. Lab — add a wall mode to `lab-hard` (env flag serving byte-identical
   500s on every route) plus a compose profile; the standard profile stays
   the negative control.
7. Tests — `wall.ts` unit tests per class (trip / no-trip, N-probe
   threshold, dead trees ignored); escalation fires once per signature and
   snoozes on `continue`; `steer` merges into live trees only and reaches
   the projection cap; console routing (revive / quit / free text /
   pending-ask priority); re-seed called with the direction; no escalation
   on the standard dead-end lab end-to-end.

Exit: the §16 F8 criteria — wall-lab escalation with steer/abort answers,
direction visible in every live tree and quoted by agents, free text
accepted in CLI and web consoles, negative controls clean, regression
green.

### 19.13 Phase F9: WebSocket-Reflector Targets — wsrx Tunnel (~1 day)

**Status: completed.** Spec: §13.6 (WebSocket-reflector targets), §14.28.
Exit criteria verified per the §16 F9 entry: suite 264/264, tsgo clean,
attack image rebuilt with `wsrx` on PATH.

1. `src/ctf/tunnel.ts` (new) — `isWebSocketTarget` (scheme check),
   `startWsrxTunnel` (allocate an ephemeral loopback port, spawn `wsrx
   connect <url> --host 127.0.0.1 --port <port>`, drain both child pipes
   continuously, poll the listener for readiness, report the wsrx stderr
   tail on failure, install hint on ENOENT), `scopeViaTunnel` (pure scope
   rewrite: loopback target + constraint line, allowlist unchanged).
2. `src/ctf/run.ts` — in `executeRun`, after the live-model check and
   before the engine stack is assembled: tunnel start hooked to the run's
   abort tree, scope rewrite, console line with the mapping; the
   control-plane registration and the terminal phase both receive the
   rewritten scope.
3. `Dockerfile.attack` + `scripts/fetch-wsrx.sh` — vendor the pinned
   `wsrx-cli` musl tarball into `attack-deps/` (gitignored, like the npm
   tarballs), verify the sha256 at build time, install to
   `/usr/local/bin/wsrx`.
4. Tests — `test/ctf/tunnel.test.ts` with stub wsrx binaries (listener
   stub, early-exit stub, ENOENT): 9 cases, no real wsrx needed.

Exit: the §16 F9 criteria.

### 19.14 Phase F10: Turn Robustness — Self-Healing Turns and the Retry Circuit Breaker (2–3 days)

**Status: completed (2026-08-04).** Spec: §14.30–33, §13.5 (contract revisions), §5.5 /
§14.14 (revised retry semantics). Design drivers are the three
model-layer failure modes from the `run-20260804-115858-0684` autopsy
(§16 F10): missing submits, timeout amnesia, silent rejections.

1. `src/ctf/agent-runner.ts` — the `submit_turn_result` `tool_result`
   hook gains per-turn validation (a `validateSubmission` closure stored
   on the handle): clean submit → capture + terminate as today; any
   rejection → return a `{ content, isError: true }` patch with the
   per-entry reasons and leave the turn open (≤ 3 submits per turn,
   counted on the handle; the third terminates regardless). `runTurn`
   gains the missing-submit nudge: stopReason endTurn with no capture →
   one nudge prompt on the same harness, then the §14.14 path.
   `runAgentTurn` replaces the fresh-harness retry with salvage
   continuation: best-effort `compact()` (errors swallowed) + resume
   prompt (continue, half scope, submit early) on the same harness;
   fresh harness only on the next turn after a final failure.
2. `src/ctf/engine.ts` — `executeTurn` injects the `validateSubmission`
   closure (tree/author/lineage/now bound, delegating to the pure
   `normalizeTurnOutput`); `applyOutcome` keeps `consecutiveFailures`
   (increment on failure outcomes, reset on records); rejection entries
   are emitted as events for the console.
3. `src/ctf/tree/types.ts` — `TreeAgent.consecutiveFailures`;
   `Budgets.maxConsecutiveAgentFailures` (default 3);
   `src/ctf/blackboard.ts` defaults the counter on load for old runs;
   `src/ctf/config.ts` + web settings schema expose the new budget.
4. `src/ctf/tree/projection.ts` — `wakeTarget` excludes circuit-open
   agents; the patrol wake path refuses them with a `circuit open` log;
   the main-agent digest lists them separately as blocked.
5. `src/ctf/prompts.ts` — every turn template adds the verbatim step
   string for `parentStep`; the system prompt states the resubmit-aware
   submit semantics and the turn-time discipline (chunk long work, submit
   partial results early).
6. Tests — rejection feedback with correction and the 3-submit cap; the
   nudge path (healed once, then parse failure); salvage continuation
   (same harness, no `-r1` session, compact attempted, resume prompt
   contents); circuit-breaker exclusion/refusal/reset; the verbatim step
   string in turn prompts.
7. Docs — §14.14/§5.5 marked revised; this section and the §16 F10 entry
   flipped to completed; manuals gain the new budget and the
   troubleshooting notes (EN + zh-CN).

Exit: the §16 F10 criteria — new tests green, full suite/tsgo/biome
clean, binary and image rebuilt, and the live comparison showing no
uncorrected rejections, materially fewer parse failures, salvage
continuation after timeouts, and `circuit open` instead of an endless
wake loop.

### 19.15 Phase F11: Agent Observability and Bounded Main-Agent Reconnaissance (5–7 days)

**Status: Slice B (Main Scout/Router convergence) implemented; Slice A
(agent observability) planned.** Spec: §13.10, §14.34–37, §16 F11, and the
F11 test matrix in §18. Implement this phase in two reviewable vertical slices:
observability first (so the current Docker behavior becomes measurable),
then Main Scout/Router convergence (so its effect is visible through the new
instrumentation). Do not modify `packages/agent` or `packages/ai`; all needed
lifecycle events and `setActiveTools()` already exist on `AgentHarness`.
Slice B landed ahead of Slice A: the four §13.10.5 budgets, the Scout →
Router phase controller with hook-enforced tool-call cap and bash clamp,
the split Scout/Router prompts, and the submit-only strict retry and
patrol-only allowlists are in place, along with the §18 Main-convergence
tests. The activity emission points named below remain unwired — Slice A
adds the observability surface and the Docker before/after acceptance.

#### Slice A — durable, role-neutral agent observability

1. **Add the activity contract and sanitization.** Create
   `src/ctf/activity.ts` with the §13.10.1 types, `sanitizeActivityValue`, a
   UTF-8-safe 2 KiB preview helper, and `AgentActivityStore`. The store takes
   a `runDir`, initializes its sequence from the last valid
   `activity.jsonl` record, serializes appends with a promise queue, keeps a
   latest-by-agent map, and exposes `list({ after, limit })` plus `current()`.
   Use the same temp+rename/`.bak` helper as forest writes for
   `main/status.json`; append the journal directly as newline-delimited JSON.
   Cap API `limit` (for example 1–1000) so a browser cannot load an unbounded
   run into memory.

2. **Extend, do not replace, the event bus.** In `src/ctf/web/events.ts`, add
   optional `activity` to `WebEvent` and preserve all current fields and the
   500-event process buffer. An activity publish performs: normalize →
   redact → bound → durable append → `main/status.json` update when
   `agentID === "main"` → normal listener fan-out. Keep persistence outside
   `WebEventBus` itself if necessary to avoid making every existing
   `publish()` asynchronous; an injected `AgentActivitySink` may own the
   append and then call the bus. The chosen ordering must guarantee that the
   same normalized record/`seq` reaches disk and SSE.

3. **Build one AgentHarness observer.** Add
   `src/ctf/agent-activity.ts` (or keep the adapter beside `activity.ts`) with
   `observeHarness(harness, identity, phase, sink) -> unsubscribe`. Consume
   `harness.subscribe()` events (`before_provider_request`, message
   lifecycle, `tool_execution_start/update/end`, retry/settled/abort) and
   map them per §13.10.2. Do not add another hook that competes with policy
   or submit hooks. Keep per-call start timestamps in a map, coalesce model
   chunks, and own one 5-second heartbeat timer per running call. Always
   clear subscriptions/timers on handle disposal.

4. **Instrument both runtime owners.** Add an optional
   `activitySink`/identity to `MainAgentDeps` and `AgentRunnerDeps`.
   `MainAgent.harness()` attaches identity `{ agentID: "main", role:
   "main" }`; `AgentRunner.createHandle()` attaches `{ agentID, root, role:
   "tree" }`. Turn entry/exit code supplies phase (`task` for tree turns,
   current controller phase for Main), attempt, and deadline. Instrument
   scheduler queue/dispatch in `engine.ts`, since a harness cannot observe
   time spent waiting before `prompt()`. Wire one per-run store/sink from
   `run.ts` and `web/supervisor.ts`; never instantiate a separate store per
   agent.

5. **Expose Main and durable history through the API.** Refactor the private
   transcript reader in `src/ctf/web/api.ts` into a role-neutral helper:
   recursively discover JSONL, parse invalid lines as today, and accept
   either `main/sessions/` or a located tree `sessions/` root. Add
   `/agents/:agentID/transcript` and `/activity`; make the legacy tree route
   delegate. Extend `forestView()` with `main` and `agentActivity`. Resolve
   archived runs entirely from disk. Change `listRuns()` freshness to the
   maximum existing mtime listed in §13.10.3, not only `forest.json`.

6. **Hydrate before following SSE.** In `ui/lib/sse.js` (and the run
   workspace loader), fetch persisted activity, seed the shared buffer and
   current-by-agent map, then attach the existing one-SSE-per-run stream.
   Track the highest activity `seq`; ignore duplicate SSE records and fetch
   `after=<seq>` after reconnect. Existing events without `activity` have no
   `seq` and continue down their old path. Do not recreate form controls
   during hydration or heartbeat refresh.

7. **Upgrade the Events and Forest views.** In
   `ui/components/eventfeed.js` and `ui/pages/tabs/eventsTab.js`, add the
   structured columns and Main/Tree + state/type filters while retaining the
   current string row. In `forestTab.js`, render a Main status band even when
   `trees` is empty, followed by a compact runtime list for current tree
   agents. Runtime state, tool elapsed time, last seen, agent forest state,
   and idea state must be separate labels; never infer one from another.
   Heartbeat updates should patch only the affected row.

8. **Make Main the graph root.** Change
   `ui/components/graph.js#setData` to accept `{ main, trees,
   agentActivity }`, reserve one fixed-size Main node above the existing
   clusters, and draw dashed edges from Main to each planted tree root.
   Preserve solid lineage edges, deterministic cluster layout, pan/zoom,
   first-fit-only behavior, and stable node dimensions. `graphTab.js` routes
   Main clicks to the unified transcript and updates subtitles/status in
   place; a heartbeat must not recompute/focus the whole viewport. The empty
   state now means no Main status is available, not "no trees".

9. **Reuse the transcript renderer.** Extract JSONL entry rendering from
   `ui/pages/agent.js` into a component used for both roles. Add a Main route
   such as `#/runs/:id/agents/main`; Main metadata shows phase/runtime/tool
   and omits tree-only fields. Keep provider-returned thinking collapsible
   and explicitly sourced from the transcript. Never label a generated
   summary as hidden thought. Update `app.css` for fixed graph node geometry,
   wrapping event columns, mobile filters, and reduced-motion behavior, then
   rebuild `ui-embedded.ts` with the existing frontend build command.

Slice A exit: the Main-only pre-seed state, Main transcript, tree tool
heartbeat, restart hydration, old events, redaction, freshness, and
desktop/mobile tests in §18 are green. Run this slice against the reported
Docker scenario before changing Main behavior and retain the activity log as
the before-state evidence.

#### Slice B — converge Main from reconnaissance to delegation

**Slice B status: implemented** (budgets, phase controller, hook-enforced
caps, prompt split, allowlist lock-down, §18 Main-convergence tests). The
activity emission mentioned in items 11–12 and the Docker acceptance in
item 15 ride on Slice A and remain open.

10. **Add and plumb Main-only budgets.** Extend `Budgets` and
    `DEFAULT_BUDGETS` in `tree/types.ts` with the four §13.10.5 keys; let the
    existing `BUDGET_KEYS` path carry them through `config.ts`, CLI overrides,
    settings validation, launch overrides, and budget updates. Add labels to
    `ui/lib/schema.js` and both user manuals. Reject non-positive/non-finite
    values; require the tool-call limit to be an integer. These values do
    not alter `agentTurnTimeoutSec`.

11. **Introduce an explicit Main phase controller.** In `main-agent.ts`,
    replace the generic seed call to `turn()` with `runScout()` and
    `runRouter()` helpers over the same `MainHandle`. A small phase transition
    method waits for idle, calls `setActiveTools()` with the exact allowlist,
    resets phase-local counters/deadline, and emits activity. Keep all tool
    objects installed once; only active names change. Guard the method so a
    second Main prompt cannot race the first.

12. **Enforce Scout budgets at runtime.** Count Scout tool executions by
    `toolCallId` in the existing tool hooks so streaming updates cannot
    double-count. A valid `submit_seeds` still terminates normally. When the
    last allowed nonterminal result settles, mark the budget reason, abort
    Scout, await idle, and enter Router. The 180-second timer follows the
    same path. Wrap the Main Bash tool's `execute` input so its timeout is
    clamped to the configured command cap and the remaining Scout deadline;
    do not rely on the model to provide `timeout`. Clear phase timers and
    counters in `finally` and on shutdown.

13. **Split seed prompts without losing intake context.** In `prompts.ts`,
    split `renderSeedGenerationTurn` into a Scout prompt and Router prompt.
    Scout receives the normalized direction, required description, optional
    target, confirmed scope, user steering, loaded-skill index, and budgets;
    it asks for enough reconnaissance to choose entrances and permits early
    `submit_seeds`. Router states the remaining time/count, points to the
    same-session observations, forbids more reconnaissance, and requires
    diverse prioritized seeds. Preserve seed schema/normalization and
    category-neutral language for Web/Pwn/RE/Crypto/Misc.

14. **Lock Router and Patrol capabilities.** Router activates only
    `submit_seeds`; its one strict retry is another Router prompt without
    changing tools. After that, reuse the existing §14.17 direction
    escalation. `patrolDecision()` activates only `patrol_decision` before
    every patrol. A steering-triggered re-seed creates a new Scout budget and
    phase in the same session. Add assertions/tests on active tool names at
    each prompt boundary so a future refactor cannot accidentally restore
    the full set during strict retry or patrol.

15. **Verify convergence and non-regression.** Add fake-harness/fake-timer
    tests for every boundary in §18, then run one Docker acceptance with a
    normal model and one deterministic non-submitting stub. Confirm from the
    new activity history that Scout transitions for the stated reason,
    Router uses the same session, tree agents receive the work, and a tree's
    long tool is unaffected. Run focused tests after each numbered item;
    finish with the full suite, tsgo, Biome, frontend build, binary build,
    attack-image rebuild, and browser smoke.

**Explicit non-goals:** exposing provider-private chain of thought; storing
unbounded command output in events; using activity as evidence; cancelling
tree-agent tools at the Main deadline; moving agents to remote workers;
changing death/revival/flag semantics; removing Main's Bash/read/write/edit
capability during the bounded Scout phase.

Exit: all §16 F11 and §18 F11 criteria, including the Docker before/after
acceptance, are satisfied.

### 19.16 Dependencies and Parallelization

```text
P0.1 ──────────────► F3
P0.2 ──────────────► F2
P0.3 ──────────────► F2, F3
F0 ──► F1 ──► F2 ──► F3 ──► F4 ──► F5 ──► F6 ──► F7 ──► F8
                                             F9 ────────┤ (independent)
                                             F10 ───────┤ (turn layer)
                                      F7 + F10 ──► F11 ┘ (runtime + UI)
```

Solo order is P0 → F0 → … → F8; F9 is independent of F8 and was pulled
forward on demand (it touches only `tunnel.ts`, `run.ts`, and the attack
image); F10 is independent of both and touches only the turn layer
(`agent-runner.ts`, `prompts.ts`, and the failure accounting in
`engine.ts`). F11's UI/API slice requires F7; its lifecycle projection and
Main convergence build on the stable F10 harness/turn behavior. Within F11,
the activity store/API and Main-phase prompt/budget tests can be developed in
parallel after the shared activity types are fixed, but observability is
integrated and live-smoked before convergence changes land. With two hands:
F1 (pure algebra) can run in parallel with
F0+F2; the F5 residue strip can start any time after F3 is green, on a
separate branch; F6's UI shell can start once F4's event shapes
stabilize. F7 builds directly on F6's web layer and does not parallelize
with it. F8 follows F7 (its steering path reuses the web console input
and the §14.17 ask channel); its `wall.ts` half is pure algebra and can
start any time after F3. F8 and F10 both touch `engine.ts` but disjoint
regions (patrol/scheduling vs turn outcome handling) and can proceed in
either order. F11 touches `main-agent.ts`, `agent-runner.ts`, web API/events,
and the three run views, so it should not run concurrently with another
change in those files without explicit ownership boundaries.

Rough solo total: **4–6 weeks** at the estimates above, dominated by F3
(F1–F7, F9, and F10 are complete; F8 adds 2–3 days and F11 adds 5–7 days).

### 19.17 Risk Register

| Risk                                    | Early mitigation                                          |
| --------------------------------------- | --------------------------------------------------------- |
| Turn ends without structured output     | P0.1 spike; strict parse-failure path (§14.14)            |
| Windows/9p rename semantics             | P0.2 spike + direct-write fallback                        |
| Upstream merge conflicts in product layer | changes concentrated in `ze-agent`; agent/ai untouched   |
| No sandbox on live targets              | Docker profile; `tool_call` policy layer; scoped tool sets |
| Context growth on long chains           | projection caps; harness `compact()` when usage pressures  |
| Cancel during patrol/agent turn leaks   | root `AbortController` + per-harness abort; tested in F4   |
| pi internal APIs drift upstream         | P0.3 inventory pins imports; fork pins the base commit     |
| Residue strip breaks the engine late    | strip last (F5), in batches, full regression per batch     |
| Control plane exposed to the network    | binds 127.0.0.1 by default; external bind requires flag + bearer token (§13.8) |
| Supervisor overruns the provider quota  | `maxConcurrentRuns` gate (default 2); console surfaces usage (§13.9) |
| Resident supervisor is a standing attack entry | loopback-only by default; remote bind requires flag + ≥16-char token from v1 (§13.9) |
| Hard-wall false positive pauses a winning run | all-live-trees conjunction + ≥N-probe threshold; once per signature; both labs as negative controls (§16 F8) |
| Direction records pollute the evidence chain | evidence-neutral kind — never satisfies claims/flag proofs; capped and labeled in projections (§4.3.5, §14.27) |
| Tunneled (wss) run widens scope to all of loopback | host-granular enforcement documented (§14.28); run inside the dedicated attack container |
| wsrx child dies mid-run, target silently vanishes | connection-reset observations surface in evidence; original URL stays in scope constraints; child on the run's abort tree (§14.28) |
| Salvage continuation balloons the session context | `compact()` before every resume prompt; cross-turn restarts stay fresh (§14.32) |
| Rejection feedback ignored, model resubmits forever | 3-submit cap per turn, then terminate and partial-merge (§14.30) |
| Activity log leaks credentials or grows without bound | redact before 2 KiB preview; paged API; no full output in events |
| Heartbeats create excessive writes/UI churn | 5s tool heartbeat; 1s model coalescing; patch one row; clear timers |
| Main budget interrupts a useful probe | 180s/12-call Scout; command clamp; same-session Router; configurable values |
| Router/patrol regains recon tools | `setActiveTools` at every phase boundary; active-name tests on retries |
| Persisted state looks live after a crash | active-run flag + last-observed timestamp; never infer liveness from history |

## 20. Follow-ups and Adopted Designs

Accepted-in-principle directions that are deliberately **not** in v1. Each
entry records the design as agreed, so adoption later is an implementation
task, not a redesign.

Section 20.1 is now adopted; the remaining entries are follow-ups.

### 20.1 Level-synchronized bottom-up synthesis (聚合轮)

**Status:** implemented. The open refill question (§5.2) is now a bounded,
evidence-scored synthesis turn; the scheduler kind remains `refill` for runtime
compatibility.

**Background.** v1 implements GoT-style generation (decompose), refinement
(re-think / refill), and evaluation-driven search (death percolation), but
deliberately has no **aggregation**: topology stays a forest, and §2.3 / §2.7
forbid merging reasoning paths. Within a tree, cross-chain synthesis happens
only implicitly (blackboard reads at turn time, refill answers informed by
children's `missing` fields). Observed CTF reality — a working exploit often
combines partial results from two sibling chains — motivates making
aggregation explicit.

**Design (as agreed):**

- **Trigger:** the same death barrier as §5.2 — all child ideas of idea I
  (owned by agent X) are dead. No new plumbing; the refill turn's *content*
  is what changes.
- **Turn content:** X scores each child's outcome against its step goal —
  scores must cite blackboard evidence records, not free-text impressions —
  merges complementary partial results, and produces **at most one**
  synthesized, forward-only next-step idea (§2.3 unchanged), or answers
  "none" with the four-field exhaustion payload as today.
- **Scope rule:** a synthesis turn may only reference records in the
  agent's **own subtree**. `mergeRecords` validates that `refs` exist, are
  in the same tree, and lie within the author's subtree. As percolation
  rises, each level's aggregation scope widens naturally.
- **Cap:** synthesis turns count against `maxRefillsPerIdea` (rename to
  `maxSynthesisPerIdea` when adopted).
- **Escalation:** if the synthesized chain dies, I flips `dead` as usual
  and percolation recurses upward — each level gets its own synthesis turn;
  root synthesis failure is tree death. "Aggregate, and if that fails,
  aggregate one level up" falls out of the existing recursion unchanged.
- **Cost control:** a pure pre-filter `synthesisViable(tree, ideaID)` skips
  the synthesis turn when all children died without usable evidence (e.g.
  zero-observation instant deaths); the idea proceeds straight to the death
  verdict. Tokens are spent only where failed chains left real material.
- **Output contract:** the product must be an executable next-step idea,
  never a polished summary of failures.

**Properties:** true GoT aggregation (multi-source merge) with
single-parent topology — aggregation as an *operation*, not a *topology
change*; merged thoughts cite sources via `refs`, keeping death/finding
auditability intact; cross-tree isolation (§2.7) untouched. Supersedes the
earlier multi-parent "synthesis node" (DAG-edge) idea, which was rejected
in favor of this form.

**Implementation:** `tree/synthesis.ts` supplies subtree discovery, evidence
selection, scope checks, and the zero-evidence pre-filter; `merge.ts` validates
idea evidence; the turn renderer requires one cited continuation or exhaustion;
the engine re-enforces the rule after the submit retry cap before merging.

### 20.2 Prompt diet: schema-as-docs and a field-ops skill

**Status:** v2 candidate. Origin: a proposal to move the blackboard
protocol out of the tree-agent system prompt into a loadable skill to
save context tokens.

**Rejected alternative (recorded so it is not re-proposed):** the
blackboard protocol itself — the turn contract (exactly one
`submit_turn_result` per turn), forward-only ideation, death honesty
(the four-field exhaustion), evidence discipline, and the scope
constraint — **stays in the system prompt**. It is constitutional
knowledge every turn requires, not situational knowledge a skill can
defer: engine enforcement (a turn without the submit call is a parse
failure → respawn) means protocol slips cost whole respawn turns, which
outweighs any prompt saving; system prompts sit in provider prefix-cache
territory while tool results cache worse; and the projection — not the
~500-token protocol text — dominates turn context, so §4.3 cap tuning is
the larger lever anyway.

**Candidate 1 — schema-as-docs.** Drop the record-shape descriptions
from the tree-agent system prompt; the `submit_turn_result` TypeBox
schema is in context every turn and already documents the fields. Keep
only the action semantics and the rules. Zero-risk trim (~100–200
tokens).

**Candidate 2 — `field-ops` skill.** Move the situational ops doctrine
(listener backgrounding with file polling, chunked scans, paging large
output) from the system prompt into a user-authored `field-ops` skill;
the system prompt keeps one pointer line ("load `field-ops` before
long-running ops"). This is progressive disclosure applied to genuinely
situational content.

**Validation requirement:** A/B both changes on the same lab target
(scripted-model harness is the rig) comparing parse-failure rate and
total tokens before adopting.

### 20.3 Previously noted follow-ups

Already deferred in-place; listed here for completeness:

- Remote-worker split (muteki-style daemon + workers) — the resident
  in-process supervisor is F7 (§13.9); worker-ization stays v2 until runs
  must live on hosts other than the supervisor's.
- Crash-replay tooling (§14.10) — rebuild/resume from `forest.json` +
  blackboards + per-agent JSONL sessions.
- Per-chain budget grants (§9) — if trees prove lopsided.
- Text-parse fallback for turn output (§14.23) — only if live runs show
  models struggling with `submit_turn_result`.

## 21. Pentest Architecture Upgrade Matrix

The following capabilities are current implementation, in the requested
sequence:

1. **Structured global fact sharing:** only evidence-backed `fact` records
   cross tree boundaries; observations, claims, plans, and free reasoning stay
   isolated. Fact evidence input is loose-on-input/strict-on-storage: entries
   are record IDs already on the tree, or inline `{quote}` excerpts that the
   engine files as `observation` records on the author's tree and cites in
   their place — stored facts always reference real records.
2. **Asset graph + execution tree:** `buildAssetGraph` projects shared facts;
   the recursive forest remains the single-parent execution model.
3. **Cross-chain synthesis:** death barriers expose bounded descendant evidence
   and accept at most one cited continuation.
4. **Deterministic campaign control:** `controlCampaign` owns stalled wakes,
   backlog planting, capacity, and exhaustion closure; Main is advisory.
5. **Live steering:** global or tree-targeted operator directions persist in
   `Forest.directions`, enter projections, and wake the target chain.
6. **Hard-wall detection:** confirmed structured blocker facts must converge
   across every live tree before scheduling pauses for operator resolution.
7. **Tool evidence:** tool results are captured by the orchestrator as bounded,
   redacted, SHA-256-addressed `tool-evidence` records.
8. **Flag state separation:** blackboard records are candidates; deterministic
   gate results live in `flagVerifications`; pending/rejected/confirmed states
   are operator-layer entities. Terminal verification fails closed and all
   confirmed multi-slots must reproduce.
9. **Category protocols:** web, pwn, RE, crypto, misc, and pentest receive
   category doctrine, recommended skills, and proof-source rules.
10. **Skill expansion:** bundled network, web, pwn, RE, crypto, forensics,
    privilege-escalation, and lateral-movement playbooks ship in the binary.
11. **Campaign state machine:** `seeding`, `running`, `paused-hard-wall`,
    `awaiting-operator`, `terminal`, `finished`, and `aborted` persist in the
    manifest.
12. **Credential/Session entities:** secret-safe credential references and
    session lifecycle entities project into the asset graph; raw secrets are
    rejected from shared facts.
13. **Container boundary:** host-launched pentest command execution defaults to
    required Docker isolation using the existing `ze-agent-attack:latest`
    runtime with an overridden `/bin/bash` entrypoint, read-only workspace,
    isolated writable scratch, dropped capabilities, pentest-only `NET_RAW` /
    `NET_ADMIN`, no-new-privileges, PID/CPU/memory limits, tmpfs, and non-host
    networking. The Compose deployment sets `ZE_CONTAINER_MODE=off` because
    ze-agent already runs inside the attack-runtime boundary; this avoids a
     host Docker socket and invalid nested bind-mount paths.

## 22. Generational Agents and Layered Private Memory

**Status:** adopted design; implementation follow-up. This section defines the
context-growth solution for long-running CTF and pentest agents. It preserves
cross-tree thought isolation: agents collaborate through cited structured facts,
never copied free-form reasoning or complete transcripts.

### 22.1 Lifetime model

A persistent child session eventually accumulates tool output, failed payloads,
decompiler listings, repeated hypotheses, and retry history. Summarizing it into
another prose message only postpones the failure: the summary grows, loses
provenance, and may reintroduce rejected ideas as facts.

The logical agent and its LLM conversation therefore have different lifetimes.
The agent remains `t1/a0` while disposable model sessions become epochs:

```text
t1/a0/e1 -> private checkpoint -> t1/a0/e2 -> private checkpoint -> ...
```

### 22.2 Four memory layers

1. **Working window:** the most recent 24--40 messages or 60k--100k tokens.
2. **Tree-private checkpoint:** structured conclusions and work state, readable
   only inside the same execution tree; no hidden chain-of-thought transcript.
3. **Shared facts and asset graph:** only the evidence-backed fact whitelist may
   cross trees, retrieved from the current asset and direct dependencies.
4. **Artifact store:** large logs, binaries, source, captures, decompilation, and
   exploits stay on disk; prompts receive paths, hashes, record IDs, and excerpts.

The private checkpoint contract is:

```ts
interface TreeCheckpoint {
  objective: string;
  confirmedFindings: readonly CitedFinding[];
  rejectedHypotheses: readonly CitedRejection[];
  attemptedActions: readonly CitedAction[];
  unresolvedQuestions: readonly string[];
  nextActions: readonly string[];
  artifactRefs: readonly ArtifactRef[];
  scopeWarnings: readonly string[];
}
```

Every finding, rejection, and attempted action must cite a blackboard record,
tool-evidence record, or artifact. Failed attempts become structured rejection
records; their conversational explanation is not promoted into memory.

### 22.3 Epoch rollover

Before retirement, an epoch writes an incremental checkpoint whose references
are validated and persisted beside the private session. The next epoch receives
the confirmed scope, current execution node, checkpoint, relevant asset-graph
facts, a small recent window, and cited artifact excerpts. Retired JSONL remains
on disk for audit/writeup but is never injected wholesale.

```text
soft       55%  update the checkpoint
hard       70%  finish the current safe action and roll epochs
emergency  82%  stop starting tools and force handoff
```

Rollover may also occur after 30--50 tool calls, 20--30 minutes, repeated turns
without new evidence, an attack-direction change, or a reconnaissance ->
exploitation -> verification transition.

### 22.4 Retrieval and invariants

Retrieval starts from the current host, service, file, function, credential/
session, or vulnerability-class node and expands only to direct dependencies.
Every handoff preserves authorization scope, flag format and proof policy,
remaining platform attempts and review threshold, rejected/submitted candidate
hashes, confirmed endpoint and credential/session references, current execution
node, hard-wall state, operator directions, and dangerous-operation constraints.

The rule is: **do not replace a long conversation with another long prose
summary**. Use short working context, cited private state, graph-selected facts,
artifact references, and disposable epochs.

## 23. DASCTF Platform Campaign Integration

**Status:** implemented as the first concrete adapter. The current code follows
`api_doc.md` and keeps competition credentials outside challenge-agent
contexts. It is the compatibility baseline for the generic Platform Skill
design in §24, not the intended long-term one-platform-only architecture.

### 23.1 Trust and process boundary

A deterministic `PlatformCampaign` coordinator is the only component that owns
the platform AccessKey and calls the competition API. It discovers challenges,
prepares environments, downloads attachments, launches runs, watches candidate
flags, submits answers, and reconciles solved state. Challenge main/tree/verify
agents receive challenge data and local attachment paths, but never receive the
AccessKey and never submit directly.

Each open unsolved challenge becomes an independent run with `maxTrees: 1`.
This expresses the platform's one-challenge/one-solving-tree model while
retaining recursive decomposition inside that tree.

### 23.2 API mapping

The typed client prefixes requests with `/slab-match/api/v1/agent` and sends
`X-Agent-AccessKey`:

| `api_doc.md` endpoint | Integration behavior |
| --- | --- |
| `GET /ctf/exercise-list` | Discovers categories/challenges, maps them to `web`, `pwn`, `re`, `crypto`, `misc`, or `pentest`, and synchronizes `hasSolved`. |
| `GET /ctf/exercise?exerciseId=...` | Reads the statement, environment state, endpoints, accounts, port/proxy mappings, and attachments. |
| `POST /ctf/build-exercise-env` | Starts an environment when required; detail polling waits for usable endpoints. |
| `GET /match/notice/now-list` | Imports current notices into campaign state and challenge constraints. |
| `POST /answer-panel/answer` | Submits normalized flag content and records the platform verdict. |

The documented match-info, score overview, notice-detail, and environment-
recovery endpoints are not required by the current solve loop and are not yet
wired into `PlatformClient`. They can be added inside the adapter without
changing the orchestration architecture.

The live service exposed both the documented `attachment.files[]` shape and a
single attachment object; the parser accepts both. Calls are serialized with a
minimum interval, and HTTP 429 retries honor `Retry-After` or exponential
backoff. Transport failures remain errors and are never treated as wrong flags.

### 23.3 Challenge launch and exact model gateway

The coordinator converts platform detail into normal run intake: description
becomes the statement; endpoints, accounts, proxy mappings, expiry, notices,
and downloaded files become constraints; and the mapped category selects its
protocol and skills. Platform runs use the user-selected `platformModel.model`
for main/tree/verify.

The platform model accepts `baseUrlMode: "base"` or `"exact"`. Exact mode treats
the configured Gateway URL as the complete request URL; base mode lets the
selected OpenAI-like or Anthropic-like adapter append its standard path. Model
credentials stay in supervisor configuration and are passed only to transport.

### 23.4 Automatic flag submission

The coordinator observes both live pending candidates and terminal verified
flags from the run result or persisted `forest.json`. All candidates use one
submission path, deduplicated by the SHA-256 hash of normalized flag content.
Plaintext flags and credentials are not persisted in campaign state.

Platform `hasSolved`, not local run completion, is the source of truth. A local
flag alone never marks a challenge solved; list/detail reconciliation can do so
after an accepted submission or a restart.

Submission is automatic while the known remaining-attempt count is greater
than `platform.manualReviewRemainingAttempts` (default 5). At or below the
threshold, the candidate enters `awaiting-review` and the operator confirms it
through the platform page or `POST /api/platform/exercises/:id/submit`. A value
of `0` postpones review until the final known attempt. Platform rejection text
is parsed for an updated remaining count; network failures do not consume the
candidate as a rejection.

### 23.5 Persistence and control plane

Campaign state stores challenge IDs, categories, run IDs, statuses, candidate
hashes, attempt counts, notices, and submission outcomes. It excludes the
platform AccessKey, model API key, and plaintext flags. The supervisor exposes
`GET /api/platform`, start/stop/sync actions, and reviewed submission; the Mixed
Challenges page is a view/controller over those routes.

### 23.6 Per-exercise lifecycle and concurrency

The mixed campaign exposes `start`, `pause`, `resume`, and `close` per exercise.
Pause is an engine scheduling gate: an already in-flight turn may settle, but
the pump and main patrol start no further work until resume. The same run ID,
forest, sessions, queue, and blackboards remain attached. Close aborts the run,
persists the exercise as `closed`, and prevents polling from relaunching it;
start explicitly clears that terminal control state and creates a fresh run.

`platform.maxConcurrentExercises` is a validated integer from 1 to 32 (default
2). In platform mode it supplies the supervisor run cap, so paused runs still
consume a slot while closed and completed runs do not.

## 24. Portable Platform Skill Standard

**Status:** initial runtime implemented. Skill import, manifest parsing, generic
client execution, DASCTF compatibility mode, shadow comparison, configurable
platform models, and required-skill prompt injection are present. Strict tool-
hook enforcement of the first `load_skill` call remains a follow-up. A competition platform
must be installable as one uploaded `SKILL.md` instead of requiring platform-
specific TypeScript changes. The file has two consumers with separate trust
levels:

- the **Agent** loads the Markdown instructions through `load_skill` to learn
  platform semantics, workflow, flag rules, and operator constraints; and
- the **Platform Coordinator** parses one restricted machine manifest embedded
  in the file and performs authenticated HTTP deterministically.

The Markdown never receives credential values and cannot execute JavaScript,
shell, templates with arbitrary evaluation, or unrestricted HTTP requests.

### 24.1 Single-file contract

The file uses normal ze-agent Skill frontmatter. `description` is the automatic
trigger surface and must state that the skill applies when a user configures or
runs the named platform:

```markdown
---
name: platform-example
description: Operate Example CTF through its Agent API. Use when the configured
  platform skill is platform-example or the target host matches Example CTF.
---
```

The body must contain these human-readable sections:

1. **Platform identity:** names, supported API version, and host-match hints.
2. **Competition workflow:** discover, inspect, initialize, poll, solve, submit,
   reconcile, and optionally recover.
3. **Challenge interpretation:** category mapping, endpoint/account semantics,
   attachment handling, notices, and flag format.
4. **Submission policy:** normalization, accepted/rejected meaning, remaining-
   attempt extraction, and when manual review is required.
5. **Safety constraints:** authorization boundary, credential non-disclosure,
   rate limits, allowed attachment hosts, and destructive-operation rules.
6. **Machine manifest:** exactly one fenced `ze-agent-platform` JSON object.

### 24.2 Machine manifest

The minimum v1 manifest shape is:

```ze-agent-platform
{
  "schemaVersion": 1,
  "platformId": "example-ctf",
  "displayName": "Example CTF",
  "auth": { "placement": "header", "name": "X-Agent-AccessKey" },
  "transport": {
    "apiPrefix": "/api/v1/agent",
    "minimumIntervalMs": 1500,
    "maxRetries": 5
  },
  "operations": {
    "listExercises": { "method": "GET", "path": "/ctf/exercise-list" },
    "getExercise": {
      "method": "GET",
      "path": "/ctf/exercise",
      "query": { "exerciseId": "${exerciseId}" }
    },
    "startEnvironment": {
      "method": "POST",
      "path": "/ctf/build-exercise-env",
      "body": { "exerciseId": "${exerciseId}" }
    },
    "listNotices": { "method": "GET", "path": "/match/notice/now-list" },
    "submitFlag": {
      "method": "POST",
      "path": "/answer-panel/answer",
      "body": { "exerciseId": "${exerciseId}", "flag": "${flag}" }
    }
  },
  "mapping": {
    "exerciseList": { "mode": "grouped", "groups": "$", "items": "corpus" },
    "fields": {
      "groupName": "name",
      "exerciseId": "id",
      "exerciseName": "name",
      "isOpen": "isOpen",
      "hasSolved": "hasSolved"
    },
    "detail": {
      "description": "description",
      "attachments": "attachment",
      "endpoints": "endpoints",
      "isNeedInit": "isNeedInit",
      "isNeedCheck": "isNeedCheck"
    },
    "submission": { "accepted": "isCorrect", "message": "message" }
  },
  "flag": {
    "acceptedPatterns": ["^(?:flag|EXAMPLE)\\{[^{}]+\\}$"],
    "submitInnerValue": true,
    "manualReviewRemainingAttemptsDefault": 5
  }
}
```

Path selectors use a deliberately small property/index grammar, not JSONPath
scripts. Operation methods are limited to `GET` and `POST`; paths must be
relative; substitution variables come from a fixed allowlist such as
`exerciseId` and `flag`; authentication comes only from supervisor settings.
The parser rejects duplicate manifests, unknown top-level keys, absolute
operation URLs, unsupported methods, executable expressions, and secret-like
values in the file.

### 24.3 Installation and selection

The dedicated **Mixed Platform** page owns the **Import Platform Skill** input. Import performs
the following deterministic steps:

1. read one Markdown file with a bounded size;
2. validate Skill frontmatter and the embedded manifest;
3. reject names that escape `~/.ze-agent/skills/`;
4. write it atomically to `~/.ze-agent/skills/<name>/SKILL.md` with a `.bak`;
5. rediscover the Skill index; and
6. make its name selectable as `platform.skill`.

`serverHost`, AccessKey, model Gateway URL, and model API key remain settings,
never Skill contents. One Skill can therefore be reused with development,
qualification, and final-event hosts without editing the Markdown.

Selection is explicit first and heuristic second. `platform.skill` wins. When
it is absent, the supervisor may match the configured host against exactly one
installed manifest. Zero matches is a configuration error; multiple matches
require operator selection. The model is never allowed to choose which Skill
receives a credential.

The same page can upload bounded Markdown, text, or JSON API documentation and
ask the separately configured platform model to produce a draft. The API
document is delimited as untrusted data; platform/model credentials are never
included. Generation terminates through one structured tool result, renders an
editable `SKILL.md`, and immediately runs the same deterministic parser used by
installation. Reported unresolved fields disable installation until the
operator explicitly confirms that they were reviewed.

The parser accepts only the v1 top-level keys shown above, exact operation and
transport key sets, safe relative paths, string-valued query/body maps, the
`${exerciseId}` and `${flag}` variable allowlist, bounded integer retry/rate
settings, safe dotted mapping selectors, compilable flag regexes, and no
secret-like values. This keeps generated Markdown advisory while the executable
HTTP contract remains a narrow, deterministic data structure.

### 24.4 Automatic Agent invocation

After the coordinator selects a Platform Skill, every platform-launched run
records its name in the constraints as a required Skill. Main Scout and tree
prompts explicitly require `load_skill(<platform-skill>)` before reconnaissance
or execution. Strict runtime rejection of other first actions is the remaining
hardening step. Children can load the full Skill when their step needs
platform-specific semantics.

This is intentional invocation rather than keyword luck: configuration selects
the Skill and the prompt names the exact required call. Once hard enforcement
lands, runtime policy will also verify it was loaded. The
Agent uses the prose instructions to interpret the platform, while discovery,
environment lifecycle, attachment retrieval, and flag submission stay in the
deterministic coordinator using the manifest.

### 24.5 Migration from the current adapter

The existing DASCTF client becomes the reference conformance fixture:

1. express its endpoint and mapping behavior in a credential-free
   `platform-dasctf/SKILL.md`;
2. run the generic client and current typed client against the same mocked
   `api_doc.md` responses;
3. require identical normalized exercises, environment decisions, notices,
   attachment metadata, flag payloads, and attempt counts;
4. switch `PlatformCampaign` to the generic client; and
5. delete the DASCTF-only mapping code only after the conformance suite passes.

This preserves the already-debugged behavior while making future platform
support a validated Skill upload rather than a code fork.

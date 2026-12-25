---
description: "CTF orchestration with one shared workspace and attack-expert Session per challenge."
kind: "package-reference"
---

# @deepseek-ai/dsh-ctf

English | [中文](README.zh.md)

## Summary

This Host service adds Ze Agent's CTF domain to DeepSeek Harness without replacing the native Web UI. Contest mode creates one coordinator Session, then one native Workspace and one lead attack-expert Session per discovered challenge. Every lead and all native DSH subagents use that challenge's workspace root directly—no worktrees or per-agent directories.

## Table of Contents

- [Architecture](#architecture)
- [Budgeted scheduling](#budgeted-scheduling)

<a id="architecture"></a>
## Architecture

```text
Competition platform adapter / 比赛平台适配器
  -> contest coordinator Session / 比赛总调度器 Session
       -> challenge A Workspace + attack expert / 题目 A 工作区 + 攻击专家 -> native subagents / 原生子 Agent
       -> challenge B Workspace + attack expert / 题目 B 工作区 + 攻击专家 -> native subagents / 原生子 Agent
```

The adapter owns remote discovery and lifecycle calls. The Host scheduler owns allocation and budgets; the coordinator makes evidence-based review decisions. An attack expert owns exactly one challenge.

<a id="budgeted-scheduling"></a>
## Budgeted scheduling

Contest mode defaults to three question slots, preferring untried questions and easy difficulty labels. Each question starts with five minutes. Time or step thresholds request coordinator review. The expert, descendants, workspace, and remote environment remain allocated during review; new steps wait while in-flight operations finish. Parent and children share steps, wall-clock active time, requests, and cumulative child allocations. Concurrent children do not multiply elapsed time. Provider retries count as requests, not additional execution steps. These policies apply to contests, not standalone `/question` Sessions.

The coordinator evaluates compact reports, verified evidence, and remaining work, then explicitly continues, pauses, or reassigns the question. Continuing an expired window adds five minutes. An early step review adjusts steps while retaining the remaining window. The initial interval is 60 steps, adapting to observed execution pace within 40–120; the coordinator may specify an interval within those bounds. Each decision needs a concrete next step; “almost solved” alone is insufficient evidence. Thirty minutes requests deep review without automatically closing the question. There is no fixed three-extension limit.

The contest page’s **Budget and scheduling** section loads settings; **Save and apply** persists them to `.ze-scheduler-policy.json` in the coordinator workspace. Overrides take precedence over environment variables. Live changes retain spent time and counters; reducing concurrency requests review of excess questions. Phase, no-progress, deep-review, and cumulative-time inputs use minutes; cooldown and timeout use seconds. Failed saves retain the draft and previous policy.

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `ZE_CTF_CONCURRENCY` | `3` | Question slots |
| `ZE_CTF_PHASE_SECONDS` | `300` | Initial window and extensions |
| `ZE_CTF_INITIAL_STEPS` | `60` | Initial review interval |
| `ZE_CTF_MIN_STEPS` | `40` | Minimum step interval |
| `ZE_CTF_MAX_STEPS` | `120` | Maximum step interval |
| `ZE_CTF_NO_PROGRESS_SECONDS` | `300` | No-progress review interval |
| `ZE_CTF_CIRCUIT_SECONDS` | `1800` | Deep review interval; maximum 1800 |
| `ZE_CTF_REVIEW_COOLDOWN_SECONDS` | `60` | Minimum interval between reviews |
| `ZE_CTF_REVIEW_TIMEOUT_SECONDS` | `60` | Review attempt timeout |
| `ZE_CTF_REVIEW_MAX_CALLS` | `4` | Requests per review attempt |
| `ZE_CTF_REVIEW_RETRIES` | `1` | Additional review attempts |
| `ZE_CTF_MAX_QUESTION_CALLS` | `0` | Emergency question request cap; 0 disables |
| `ZE_CTF_MAX_CONTEST_CALLS` | `0` | Emergency contest request cap; 0 disables |
| `ZE_CTF_COORDINATOR_CALLS` | `0` | Emergency coordinator request cap; 0 disables |
| `ZE_CTF_MAX_QUESTION_SECONDS` | `0` | Emergency cumulative active time cap; 0 disables |
| `ZE_CTF_MAX_CHILDREN` | `2` | Live children per question; 0 disables delegation |
| `ZE_CTF_MAX_CHILD_SPAWNS` | `20` | Cumulative child allocations across generations |

Both platform images accept these variables. Direct plugin configuration uses `scheduler` fields in [the policy schema](src/policy.ts), with durations in milliseconds. Normal thresholds request review; explicitly enabled emergency hard caps may stop work directly. Emergency caps default to zero; the old 60-question-call and 600-contest-call caps no longer govern normal scheduling.

Experts call `report_progress` with findings, remaining work, blockers, estimated duration, and 1–8 evidence files. Files must be nonempty, inside the shared root, and at most 1 MiB each; repeated content does not refresh progress. The coordinator inspects bounded excerpts of reported evidence without copying expert transcripts. Reviews have request limits, timeouts, and retries. Exhaustion enters `review_failed`, retaining the environment and slot. The page shows the error with **Retry review** and **Pause and release** actions. Model failure is not a judgment about question value. Reviews run serially; review waiting does not consume question active time.

Verified completion, explicit pause/reassign decisions, or enabled emergency hard caps initiate cleanup. The Host saves `.ze-checkpoint.json`, stops and drains the old lineage, releases the environment, and saves again. Reassignment creates a new Session in the same workspace with cumulative usage and compact reports; continuation keeps the original expert. Restart conservatively counts interrupted elapsed time and requests review before resuming. Repeated startup never refills budgets. Version 1 journals migrate to version 2, preserving requests and lineage; unavailable historical steps start at zero. Legacy fixed request caps are not inherited automatically.

Completed expert Sessions stay visible in their workspace with native conversation and tool history. The scheduler first persists its execution fence, then asks activity owners to stop, awaits settlement, and releases the target. Completion cleanup does not archive the conversation.

## Cyber Arena adapter

The built-in `cyber-arena` adapter implements the `arena-agent/1` Challenges API. The Host reads `ARENA_SOLVER_BASE_URL` and `BENCHMARK_TOKEN` from its process environment. The token is only sent in the server-side `BENCHMARK_TOKEN` header. It is never returned by remotes, written to state, passed to a model, or exposed to the browser.

The adapter supports discovery, environment start/poll, `flag`/`text`/`file_ref` submission, environment close, file list/download, live refresh, and attempt finish. Cyber Arena's three-environment limit is surfaced to the coordinator.

## TSecBench adapter

The built-in `tsecbench` adapter implements TSecBench's `/openapi/v1/challenges` task API. Hosted runs read `BENCHMARK_BASE_URL` and `BENCHMARK_TOKEN` from injected environment variables and start automatically. Local runs may provide the same connection through the competition page; those values stay in Host memory for the current process and are never written to workspace state, manifests, logs, or model context.

The adapter supports discovery, the three-environment limit, multi-flag scoring, environment start and close, explicit score-reducing hints, live refresh, and flag submission. Closing and starting a challenge again resets a damaged environment through the platform's idempotent lifecycle API.

## CTF² adapter

The remote-only `ctf2` adapter supports DASCTF Agent competitions, stage discovery, account quotas, personal attachments, environment start/poll/renew/close, flags, multi-flag suites, and participant-specific choices. Local connection fields appear in the native competition page; there is no hosted upload or Docker auto-start path. See the [CTF² connection guide](../../../deploy/ctf2/README.md) for setup, transport configuration, and supported challenge types.

DAS returns `status="none"` for an unallocated target; the adapter sends an explicit start request for that state. Deletion acknowledgement alone does not release a scheduling slot: cleanup waits for environment absence and, when supplied, removal from the account allocation list. Cleanup failures remain visible with the slot occupied.

Platform quotas cap scheduled question concurrency, including later Web UI changes. Saved settings retain requested concurrency; runtime uses the lower of that value and platform capacity. Before reconnection, saved discovery limits supply the cap; a fresh connection supplies the current cap. Questions already marked complete at discovery do not allocate an expert or spend model calls. Remote connections are bound to the Agent and competition identity; an existing workspace cannot be silently switched to another contest.

## State and recovery

- `.ze-question.json`: authoritative challenge state.
- `.ze-contest.json`: authoritative coordinator state.
- `.ze-contest-manifest.json`: credential-free discovery snapshot for recovery and audit.
- `.ze-scheduler.json`: durable queue, shared counters, lineage fences, and bounded progress reports.
- `.ze-checkpoint.json`: question handoff record; evidence remains in the same workspace.
- `/question <question.json>`: local single-question mode.
- `/contest <contest.json>`: local manifest-based contest mode.

An existing coordinator workspace retains counters and reviews interrupted questions before continuing or reassigning them. Repeated `contest_start` calls do not revive paused questions or refill budgets. A different contest or platform requires a new workspace. Never run two Host processes against one contest workspace.

## Platform extension point

`ctx.zeCtf.registerPlatform()` registers a uniquely named adapter. Discoverable adapters automatically appear in the Web page's platform selector. An adapter may declare local connection fields and implement readiness reporting, discovery, challenge lifecycle, hints, files, answer submission, refresh, and finish. The built-in `manifest` adapter remains available for offline workflows and does not claim remote verification.

## Model Experience

### Contest orchestration

#### What the model sees

The coordinator receives stable role instructions, contest identity, challenge count, environment limit, and `contest_status`/`refresh_contest`/`finish_contest`. Each attack expert receives only its challenge metadata, exact workspace root, shared-root policy, and lifecycle tools supported by the selected platform. Platform credentials are never model-visible.

#### Token effect

Contest startup appends one coordinator task and creates question tasks only as slots become available. The Host manages the queue without model polling and invokes the coordinator for review events. Replacements receive compact evidence reports instead of the old conversation. Thresholds bound review intervals, not request size or monetary cost; native compaction owns history length.

#### KV Cache effect

Role instructions and tool catalogs remain prefix-stable after initialization. Contest and challenge metadata vary after that stable prefix.

## Known Limitations and Deferred Work

- Local UI credentials are process-memory bindings and must be entered again after the Host restarts.
- Recovery is Session-oriented; the package does not supervise a crashed Host process.
- Evidence novelty is a bounded heuristic: changed files do not prove semantic progress. The coordinator must assess whether evidence supports the next step.
- Budget-paused questions require an operator decision; restarting does not silently restart them. Legacy contests without a budget journal begin accounting at adoption, not retroactively.

Workspace state writes are atomic and serialized. Workspace identity is canonicalized so two challenges cannot alias the same root.

### Dev Note

The [architecture decision](../../../.agents/notes/implemented/architecture/2026-12-25-ctf-review-budgets.md) records review ownership and version 2 journal tradeoffs.

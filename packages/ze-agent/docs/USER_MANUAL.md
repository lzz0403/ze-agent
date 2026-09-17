# ze-agent User Manual

**澤agent** — a dedicated CTF agent built on a recursive Tree-GoT engine: a main
agent plants seed attack trees, tree agents execute and decompose recursively,
per-tree blackboards coordinate evidence, and death percolates bottom-up until
a flag is verified with evidence matching the challenge mode or the forest is exhausted.

[中文版用户手册 →](./USER_MANUAL.zh-CN.md)

## Contents

- [1. Requirements](#1-requirements)
- [2. Getting ze-agent](#2-getting-ze-agent)
- [3. First Boot & Configuration](#3-first-boot--configuration)
- [4. Skills — Your Tradecraft Library](#4-skills--your-tradecraft-library)
- [5. Running a Job from the CLI](#5-running-a-job-from-the-cli)
- [6. The Single-Run Web Control Plane](#6-the-single-run-web-control-plane)
- [7. Supervisor Mode (`--serve`)](#7-supervisor-mode---serve)
- [8. The Web UI, Page by Page](#8-the-web-ui-page-by-page)
- [9. HTTP API Reference](#9-http-api-reference)
- [10. Run Artifacts](#10-run-artifacts)
- [11. Docker — the Attack Image](#11-docker--the-attack-image)
- [12. Sharing ze-agent](#12-sharing-ze-agent)
- [13. Safety, Scope & Compliance](#13-safety-scope--compliance)
- [14. Troubleshooting & FAQ](#14-troubleshooting--faq)

---

## 1. Requirements

| Requirement | Notes |
| --- | --- |
| A model credential | A Kimi-compatible endpoint token (see [§3.3](#33-precedence--environment-variables)). Every LLM call (tree agents, main agent, verify/writeup) uses it. |
| Node ≥ 22 + npm | Only when running from source (`npx tsx`). Not needed for the compiled binary. |
| bun (optional) | Only to compile the binary yourself (`build:binary`). |
| Docker (optional) | Required for the attack image (live targets, the full security toolchain). |

There are two ways to run ze-agent, and they differ in what the user needs:

| Mode | Command | Use it for |
| --- | --- | --- |
| Single run (CLI posture) | `ze-agent --target <url>` | One engagement at a time, terminal-first. |
| Resident supervisor | `ze-agent --serve` | Settings, multiple concurrent runs, everything from the browser. |

---

## 2. Getting ze-agent

### 2.1 From source

```bash
cd pi-main
npm install
npm run build
cd packages/ze-agent
npx tsx src/cli.ts --help
```

### 2.2 Compiled binary

```bash
cd packages/ze-agent
npm run build:binary        # → dist/ze-agent(.exe) — single file, runtime embedded
./dist/ze-agent --help      # runs with no Node/bun installed
```

Cross-compile for another platform with `bun build --compile --target bun-linux-x64 …`, or build inside the attack container for Linux.

### 2.3 Docker attack image

The prebuilt image `ze-agent-attack:latest` (Kali toolchain + ze-agent) is the
recommended way to work on live targets — see [§11](#11-docker--the-attack-image).

---

## 3. First Boot & Configuration

### 3.1 The config file `ze-agentdev.json`

On first boot, ze-agent **seeds `~/.ze-agent/ze-agentdev.json`** with safe
defaults when no config exists anywhere (no `--config`, no
`<cwd>/ze-agentdev.json`, no user file). The seeded file deliberately contains
**no credentials** — add those yourself. Edit the file directly, or use the
web **Settings** page (which validates and keeps a `.bak`).

Discovery order: `--config <path>` → `<cwd>/ze-agentdev.json` →
`~/.ze-agent/ze-agentdev.json`. A ready-to-copy sample ships as
`packages/ze-agent/ze-agentdev.example.json`.

This development build does not auto-discover the retired `ze-agent.json`.
Copy any still-valid settings into `ze-agentdev.json` manually and omit the
removed `platform.adapter` / `platform.skill` keys.

### 3.2 Every field

| Field | Type | Meaning |
| --- | --- | --- |
| `model` | string | Default model id for all roles (e.g. `"k3"`). |
| `mainModel` / `treeModel` / `verifyModel` | string | Per-role model overrides. Generic endpoints accept a bare id or `kimi/<id>`; OpenCode Go accepts a bare id or `opencode-go/<id>`. |
| `baseUrl` | string | Endpoint URL, e.g. `https://api.kimi.com/coding`. |
| `baseUrlMode` | string | `"base"` (default) lets the selected protocol append its standard request path; `"exact"` treats `baseUrl` as the complete request URL and appends nothing. |
| `api` | string | Endpoint adapter: `"anthropic"` (default), `"openai"` (chat/completions compatible), or `"opencode-go"`. OpenCode Go selects messages, chat/completions, or responses from the bundled model catalog, needs no `baseUrl`, and sends a stable per-Agent `x-opencode-session`. |
| `token` | string | Direct access token. Prefer `credentials` over committing a raw token. |
| `credentials` | string | Path to a JSON file with an `access_token` (checked on every request, so rotation is picked up). |
| `budgets` | object | Any subset of the ten §9 budgets (table below). |
| `maxConcurrentRuns` | number | Supervisor-only: cap on simultaneously active runs (default `2`). |
| `webPort` | number | Web control plane port (default `4317`). |

Invalid keys or values are **hard errors** — a silently ignored budget is a
safety problem, so startup refuses to continue with the full problem list.

### 3.3 Precedence & environment variables

```
CLI --model  >  ze-agentdev.json  >  ZE_* environment  >  built-in defaults
```

| Env var | Meaning |
| --- | --- |
| `ZE_KIMI_TOKEN` | Direct token (fallback for `token`). |
| `ZE_KIMI_CREDENTIALS` | Credentials file path (fallback for `credentials`). |
| `ZE_BASE_URL` | Endpoint URL (fallback for `baseUrl`). |
| `ZE_BASE_URL_MODE` | URL mode `base`/`exact`; `exact` disables protocol path suffixes. |
| `ZE_API` | Endpoint adapter `openai`/`anthropic`/`opencode-go` (fallback for `api`; an unrecognized value falls back to `anthropic`). |
| `OPENCODE_API_KEY` | OpenCode Go API key, used when `opencode-go` is selected and config has no `token`. |
| `ZE_MODEL` | Default model id (fallback for `model`). |
| `SPIKE_*` | Legacy aliases of the four above, still honored. |

Default credential file: `~/.kimi-code/credentials/kimi-code.json`.

### 3.4 Budgets reference (`budgets` object)

| Key | Default | Meaning |
| --- | --- | --- |
| `maxTrees` | 6 | Live seed trees (a dead tree frees its slot). |
| `maxDepth` | 5 | Max lineage length in a tree. |
| `maxNodesPerTree` | 16 | Agents per tree. |
| `maxTotalNodes` | 48 | Agents across the forest. |
| `maxIdeasPerTurn` | 3 | Decomposition fan-out per agent turn. |
| `maxRefillsPerIdea` | 2 | Refill questions per idea before forced death. |
| `maxConcurrentAgents` | 6 | Agent turns running at once per run. |
| `agentTurnTimeoutSec` | 600 | Per-turn timeout; a timeout is an execution failure. |
| `maxAgentRespawns` | 2 | Same-session salvage continuations after timeout/provider failures. |
| `maxConsecutiveAgentFailures` | 3 | Failed turns before the agent's wake circuit opens. |
| `patrolIntervalSec` | 120 | Main-agent patrol cadence. |
| `mainReconMaxToolCalls` | 12 | Maximum Scout tool executions before the Router phase. |
| `mainReconCommandTimeoutSec` | 90 | Maximum single Scout Bash execution. |

CLI override: `--budget maxTrees=2 --budget maxTotalNodes=12` (repeatable).
Runtime override (active run): the web **Budgets** form or
`POST /api/runs/:id/budgets`.

---

## 4. Skills — Your Tradecraft Library

Skills are playbooks the agent routes on. ze-agent ships a **bundled base
library** (`ctf-web`, `re-unicorn-emulation`) embedded into every build —
zero setup, works out of the box, and the `bun compile` binary / Docker
image are self-contained (no skill volume mounts). Your own skills layer
on top, and a same-named user skill **overrides** the bundled one. The
format guide lives at `packages/ze-agent/skills/README.md` +
`skills/template/SKILL.md`.

- **Location:** `~/.ze-agent/skills/<skill-name>/SKILL.md` (one directory per
  skill; attachments live beside `SKILL.md`). The bundled base is
  materialized to the `~/.ze-agent/skills-bundled/` cache on every
  discovery — never edit that directory, it is fully overwritten.
- **Format:** YAML frontmatter — `name` (must equal the directory name,
  lowercase-hyphen), `description` (the routing line agents see), optional
  `disable-model-invocation`. The body follows the template: Checklist →
  Tool-command cheatsheet → Payload examples → What looks promising → Known
  dead ends.
- **How agents use them:** the system prompt lists only `name` + `description`
  (progressive disclosure). An agent pulls a full body on demand with the
  `load_skill(name)` tool — unloaded skills cost no context. The launch-time
  run discovers the library and prints what it found.
- **Layering:** prompts are behavior rules, the blackboard is case facts,
  skills are reusable tradecraft. Run-local dead ends belong on the
  blackboard; global dead ends belong in a skill.

---

## 5. Running a Job from the CLI

### 5.1 The intake walkthrough

```bash
npx tsx src/cli.ts --category web --description "Audit the local lab" --target http://127.0.0.1:8080
./dist/ze-agent --category re --description "Reverse ./chall"  # no Target
```

You will see, in order:

1. The 澤agent banner (and `created default config: …` on first boot).
2. **Collect** — questions for: direction (`web/pwn/re/crypto/misc/pentest`), required
   challenge description, optional authorized target, additional scope, and
   rules-of-engagement constraints. `q` at any question aborts.
3. **Confirm** — the full scope and budgets rendered; only an explicit `yes`
   starts the run. `no`/`edit` loops back to collect.
4. `run created: <worktree>/.ctf/<runID>/` — the engine takes over: main
   agent generates seeds, trees grow, progress lines stream.
5. **Terminal phase** — automatic verify + writeup:
   `terminal verdict: …; writeup: …/writeup.md`.

### 5.2 Local challenges without a Target

Leave Target empty for local RE, Crypto, Misc, and similar challenges. The Main
Agent first uses `bash/read/write/edit/load_skill` to inspect the attachments,
then creates tree entry points from that reconnaissance. Network commands are
denied in this mode, and a flag requires local command-output evidence. Bare
`ze-agent` (or `ze-agent --web`) asks for every missing field interactively.

### 5.3 Scope file (`--scope-file`)

Pre-seed the intake from JSON (anything missing is still asked):

```json
{
  "category": "web",
  "description": "Audit the authorized lab and recover the flag",
  "target": "https://target.htb",
  "scope": ["target.htb", "10.10.10.0/24"],
  "constraints": ["no brute force on /login"],
  "flagTemplate": "flag\\{[0-9a-f]{32}\\}"
}
```

`flagTemplate` (also CLI `--flag-template <regex>`) is an optional flag
format: a candidate must full-match it
(`^(?:template)$`, anchored) or the deterministic gate auto-rejects it. A
regex that does not compile is reported at intake and counts as a mismatch.

`flagCount` (also CLI `--flag-count <n>`;
integer 1–32, default 1) declares a multi-flag challenge: every tree
collects its own `flag1..flagN` slots — agents submit each candidate with
its target slot plus soft context (`target`/`port`/`service`/`vuln`) that
feeds the claimed-attack-surface views, every confirmation fills exactly
one slot in the candidate's tree, and the run ends only when every tree's
slots are operator-confirmed. A confirmed flag is a milestone, not the
end: the engine wakes the author to keep going deeper (privilege
escalation, root flags, lateral recon) while you decide. For `pentest`
work the recommended posture is 3 slots plus forest-scale budgets
(maxTrees 6 / maxDepth 6 / concurrency 4 — set via CLI `--flag-count 3`
or the Settings budgets), and pentest runs steer themselves: the Scout seeds one tree per
confirmed service port, tree agents follow a pentest playbook (own your
host:port, whoami → privesc → root flag, lateral targets spawn child agents in-tree),
and every role sees the claimed attack surface so earned ground is never
re-trodden. Duplicate flag VALUES never queue twice: a candidate matching
an already-confirmed (any tree, any slot) or already-queued string is
auto-passed at the gate. A candidate declaring an already-confirmed slot
still queues — you pick the open slot at confirm time (the console's
accept dialog always lists the tree's open slots; the CLI requires
`flag accept <recordID> <slot>` when the declared slot is taken).

### 5.4 WebSocket targets (`ws://` / `wss://`) — the wsrx tunnel

Some platforms hand out a WebSocket traffic-reflection endpoint as the
target, e.g. `wss://ctf.xidian.edu.cn/api/traffic/<token>?port=80` — every
WebSocket connection to that URL is a fresh TCP stream into the internal
service. Just pass it as the target; ze-agent converts it automatically:

```bash
ze-agent --target "wss://ctf.xidian.edu.cn/api/traffic/<token>?port=80"
```

At run start the engine launches a `wsrx` (WebSocketReflectorX) client
that binds an ephemeral loopback port, and the confirmed scope is rewritten
to `http://127.0.0.1:<port>` — the console prints the mapping:

```text
WebSocket target — tunneling via wsrx: wss://ctf.xidian.edu.cn/api/traffic/<token>?port=80 → http://127.0.0.1:39127
```

- The tree agents attack the plain HTTP loopback endpoint; each TCP
  connection is relayed through a fresh WebSocket dial by wsrx.
- The original `wss://` URL stays visible as a scope constraint (and in the
  writeup). The remote host is **not** added to the attack allowlist — only
  the wsrx process talks to it.
- The wsrx process is run infrastructure: it dies automatically when the
  run ends or is aborted. Never kill it mid-run — the target vanishes.
- `wsrx` ships in the attack image. On a bare binary install, put the
  `wsrx` executable on `PATH` (see the project's releases); a missing
  binary aborts the run with an install hint before any model call.
- Note: scope enforcement is host-granular, so a tunneled run puts all of
  `127.0.0.1` in scope — another reason to run inside the dedicated attack
  container.

### 5.5 During the run

| Input | Effect |
| --- | --- |
| Free text / `steer [tN/a0] <direction>` | Applies global steering, or targets one execution tree when a root is supplied. Explicit operational commands (`revive`, `flag`, `kill`, `wake`) remain available while a question is pending; the next non-command line answers it. |
| `revive <recordID> <reason>` | The only revival channel: flips a dead idea record back to `alive` (never cascades) and wakes its owner. Example: `revive t2/r7 a WAF bypass exists via encoding`. |
| `flag` | Lists the operator flag queue: accepted flag, pending candidates (record ID, candidate, soft context, proof command), rejected strings. Multi-flag runs additionally lead with the per-tree `flag1..flagN` slot occupancy (each tree's confirmed/open slots with their context). |
| `flag accept <recordID> [slot]` | Confirms a pending candidate into its slot: in a single-flag run the flag is set, the forest halts, and the run enters the terminal phase; in a multi-flag run one slot fills in the candidate's tree and the forest keeps working until every tree's slots are confirmed (a slot-less accept is refused with the open slots named — name an open slot when the declared one is taken; duplicate values of already-earned or queued flags never reach the queue). |
| `flag reject <recordID> [reason]` | Voids the candidate (the same string never pends again) and wakes its author with your reason so the chain keeps working. |
| `kill <agentID>` | Operator shutdown: kills the agent and its whole descendant subtree — in-flight turns are aborted, queued turns dropped, the ideas flip dead leaf-first (killing a root kills its tree). Nothing is deleted: `revive <recordID> <reason>` brings any killed record back individually. |
| `quit` / `q` / `exit` / `abort` | Aborts the run; every session and blackboard stays on disk. |
| `Ctrl+C` | Same as `quit` (root `AbortController`). |

**Flags wait for you.** A candidate that passes the deterministic gate no
longer ends the run by itself: it joins the pending queue (also shown in the
web console) and the forest keeps working — other agents may submit further
candidates, and a rejected candidate's string stays banned. While any
candidate is pending the run refuses to finish, so an unanswered queue is
never stranded. The same accept/reject entries exist in the web console
(panel buttons and the input line). In a multi-flag run (`flagCount` > 1) a
confirmation fills one slot in the candidate's tree instead of ending the
run — a tree completes only when all of its `flag1..flagN` slots are
confirmed, and the run ends when every tree is complete; the console's flag
panel groups the slot grid by tree above the pending queue (with each
slot's host:port/service/vuln context) and always offers the slot choice
on accept (the tree's open slots listed, defaulting to the declared one
when still open).

### 7.3 Pentest collaboration and graphs

Execution trees share one logical run blackboard. An agent receives a bounded
projection of observations, supported or verified claims, notes, and flag
records written by other trees. Lineage, refill ownership, and record authorship
remain tree-local and immutable, so a consumer must independently reproduce
cross-tree evidence before citing it as proof. Pentest structured facts with the
fixed types `asset`, `service`, `finding`, `access`, `route`, `credential`, and
`session` continue to build the global asset graph with source tracking.

### 5.6 The worktree — running inside a project folder

ze-agent treats the **working directory it starts in** as the worktree. It
decides three things: where `.ctf/` is created, where `ze-agentdev.json` is
discovered (a worktree file beats the user-level one), and the working
directory of every agent tool (`bash`, `read`, `write`, `edit`).

```bash
cd /path/to/your-project
ze-agent --serve                 # or: ze-agent --target <url>
# runs land in /path/to/your-project/.ctf/<runID>/
# /path/to/your-project/ze-agentdev.json (optional) overrides ~/.ze-agent settings
# tree agents operate with cwd = your project folder
```

With Docker, mount the project folder instead of the default workspace:

```bash
docker run --rm -it --cap-add NET_RAW --cap-add NET_ADMIN -p 4317:4317 \
  -v "/path/to/your-project:/workspace" -w /workspace ze-agent-attack --serve
# or with the compose stack:
ZE_WORKSPACE=/path/to/your-project docker compose up -d
```

Notes: add `.ctf/` to the project's `.gitignore`; agents may **read and
write** the project (only `.ctf/` paths are hook-denied) — intended for
source-audit challenges, so do not point it at production trees; the web UI
lists runs per worktree, so runs from different project folders stay separate.
Every agent keeps its scratch files out of your project root: agent `t1/a0`
works in `.ctf/<runID>/work/t1-a0/`, the Scout in `work/scout/`, the verify
role in `work/verify/` (created automatically; proof artifacts still land
under the run directory via save_artifact).

### 5.7 What you get

- **Flag found & confirmed** → a gate-passed candidate waits for your
  `flag accept` (CLI or web console) before it counts; targeted challenges
  require remote proof, targetless challenges require local command output.
  Verify then independently re-runs the proof command and the writeup carries
  the winning lineage.
- **Forest exhausted** → the unresolved report: per-tree chains, death
  reasons, blocked agents, refused/untried ideas, your revivals.
- Everything is preserved under `.ctf/<runID>/` ([§10](#10-run-artifacts)).

---

## 6. The Single-Run Web Control Plane

Add `--web` to any single run to embed the control plane (default
`http://127.0.0.1:4317`):

```bash
ze-agent --web --target <url>         # control plane alongside the CLI run
ze-agent --web-intake --target <url>  # also answer the intake in the browser
ze-agent --web-host 0.0.0.0 --web-token <≥16 chars> --target <url>  # remote access
```

The plane serves runs, forest, trees, transcripts, artifacts and the live SSE
feed, plus revive / wake / budgets / abort / flag-confirmation controls — the
same entries as the CLI. Only one run is attached; history stays browsable.

---

## 7. Supervisor Mode (`--serve`)

```bash
ze-agent --serve
# web control plane: http://127.0.0.1:4317
```

The resident supervisor hosts the web UI plus **N in-process engine runs**
(default cap `maxConcurrentRuns: 2`; launches beyond the cap are refused with
the reason). Use it to:

- manage settings from the browser (no hand-editing JSON),
- launch runs from the **Chat page** in Solve mode (pick a category chip, send the description),
- watch and steer every active run from its **Console**,
- keep all history (`.ctf/`) browsable across restarts.

`Ctrl+C` aborts every run and closes the plane. Remote binding follows the
same rule: `--web-host <host> --web-token <token of ≥16 chars>`.

---

## 8. The Web UI, Page by Page

The **Chat** page (`#/chat`) is the main entrance of the control plane: a server-side multi-session list on the left (JSONL sessions persisted under `<worktree>/.ze-agent/chat-sessions/`), a centered 748px message column and a sticky composer on the right. The assistant carries `bash / read / write / edit` tools against the current worktree; thinking and tool calls collapse to single rows that expand into IN/OUT detail cards. The model resolves from `ze-agentdev.json` (`model`/`baseUrl`/`token`) and is re-read on every send — settings edits take effect immediately. Dangerous bash commands (`rm -rf /`, fork bombs, …) are blocked by a policy hook, and `.ze-agent/chat-sessions/` is off-limits to tools.

The composer carries a dsh-style **mode chip** at its lower left (a pill that opens an upward popup):

- **Chat**: free-form conversation with tools (default).
- **Solve**: reveals a category chip (`web`/`pwn`/`re`/`crypto`/`misc`/`pentest`; its popup footer takes an optional target). The message body is the challenge description — sending it POSTs `/api/runs` and inserts a run card into the flow (category, run ID, "open console" link). Budgets and role models come from the Settings defaults; finer overrides (`flagTemplate`/`flagCount`/budgets/role models) remain a CLI affair.
- **Platform Coordinator**: a coordinator status capsule appears above the composer (platform host, running/stopped, exercise count, sync/start/stop buttons); clicking it opens a popup with exercise cards, solver stages, and recent coordinator events. Sending messages in this mode is still free-form chat.

**Platform mode**: enable it and fill in `platform` (Benchmark Base URL, Benchmark Token, poll interval, and concurrency) under Settings. The coordinator uses the TSec Benchmark `/openapi/v1/challenges` contract to poll challenges, progress, statement changes, and container state. Each challenge first launches one focused GoT solver (`maxTrees: 1`) that ranks multiple directions and may delegate only bounded child tasks. If it ends before every flag is accepted, the coordinator automatically launches the original full multi-agent forest. Updates are steered into the run's unified blackboard. Challenge agents never receive the `BENCHMARK_TOKEN`; only the coordinator starts/closes containers and submits flags. Because the platform charges score for hints, hints are fetched only after explicit operator confirmation.

Choose `mode: "normal"` for ordinary single-challenge or pentest work and `mode: "platform"` for central platform coordination. Files that contain `platform` but no `mode` are read as platform mode. The removed `platform.adapter` and `platform.skill` keys are rejected instead of silently selecting legacy behavior.

Set `platform.maxConcurrentExercises` from 1 to 3 to choose how many exercise runs may be active or paused simultaneously; the default is 3, matching the benchmark's active-container limit. Per-exercise **Pause** stops new engine scheduling after current in-flight turns settle and **Resume** continues the same run. **Terminate** aborts the run permanently and closes the container. **Restart** returns it to the focused stage and creates a new run ID.

The dedicated platform gateway is optional. If **Use dedicated model gateway** is unchecked, no `platformModel` is written and platform solver runs inherit the ordinary default model configuration. If checked, platform mode uses `platformModel.model` for main/tree/verify. Generic adapters route through its `baseUrl`, `api`, credentials, and `baseUrlMode` (`"base"` or `"exact"`); `opencode-go` uses catalog-managed endpoints and only needs the model and credentials. Persisted coordinator state contains challenge IDs, run IDs, stage history, flag progress, candidate hashes, and monitoring events, but no benchmark token, model API key, or plaintext flag.

| Page | What it does |
| --- | --- |
| **Runs (home)** | Every run with status badges (active / alive / dead / completed) and flags — each card also shows the run's start time and its total elapsed time (live runs tick). Active runs open their Console; finished runs open their Forest page. A waiting intake/question shows a card on top. |
| **Chat** | Free-form conversation plus a mode chip on the composer: Chat / Solve / Platform Coordinator (coordinator capsule + exercise stages and events). |
| **Settings** | Categorized layout editing `ze-agentdev.json`, including the TSec Benchmark connection and optional platform model gateway. Empty = key not written. Save validates the whole document and keeps `.bak`. Changes apply to the **next launch**. |
| **Console → Console tab** | Live event stream (SSE) + progress snapshot + an input line: free text steers globally, `steer tN/a0 <direction>` targets a tree, and `revive`, `wake`, `kill`, `flag accept/reject`, and `quit` remain commands. A pending engine question always consumes the next line before command or steering dispatch. The header shows the run's start time, end time, and total elapsed (ticking while live). The flag confirmation panel lists pending candidates with accept/reject buttons (reject asks for a reason) and refreshes live; multi-flag runs lead with the per-tree `flag1..flagN` slot grid (each tree's N/M progress, confirmed slots with their host:port/service/vuln context; accept always offers the slot choice — the tree's open slots listed, defaulting to the declared one when still open), and pending candidates carry a tree pill plus their soft context. Quick buttons: budget edit, Abort. Pending engine questions render as a form. |
| **Console → Forest tab** | The agent tree graph (state + idea status per node) and the blackboard record feed, newest first; dead-idea cards carry the **Revive** button. |
| **Console → Artifacts tab** | `writeup.md` and everything under `exploit/ mirror/ source/ local-lab/`, viewable and downloadable. |
| **Intake** | Answers intake questions in the browser (single-run `--web-intake` posture). |

---

## 9. HTTP API Reference

All endpoints are JSON unless noted. Controls accept only the **active** run
(reads work for any run on disk). When a token is configured it is required on
every `/api/*` call (`Authorization: Bearer <token>`; SSE also accepts
`?token=`).

| Method & path | Purpose |
| --- | --- |
| `GET /api/runs` | List runs (+ current intake view). |
| `POST /api/runs` | **Launch a run** from the wizard → `201 { runID }` or `409 { problems }`. |
| `GET /api/intake` | Current intake/question view. |
| `POST /api/intake/confirm` | Answer the pending intake question. |
| `GET /api/runs/:id/forest` | Forest summary: snapshot, budgets, trees, leftover seeds, directions, hard walls, campaign state, shared facts, and the asset graph. |
| `GET /api/runs/:id/trees/:root` | The tree's full blackboard (agents + records). |
| `GET /api/runs/:id/trees/:root/agents/:aid/transcript` | The agent's JSONL session entries. |
| `GET /api/runs/:id/artifacts` | List run artifacts. |
| `GET /api/runs/:id/artifacts/<path>` | Download one artifact (symlink-escape checked). |
| `GET /api/runs/:id/events` | SSE live feed (`Last-Event-ID` replay, heartbeat). |
| `GET /api/runs/:id/console` | Console view: active?, pendingQuestion?, result?. |
| `POST /api/runs/:id/console/input` | One console line (`revive…`, `wake <agent>`, `kill <agent>`, or an answer). |
| `POST /api/runs/:id/revive` | `{ recordID, reason }` → `reviveIdea` (unknown/alive → `409`). |
| `POST /api/runs/:id/wake` | `{ agentID }` → the §7 wake path (running/dead → `409`). |
| `POST /api/runs/:id/hard-wall` | `{ action: "continue" | "steer" | "abort", direction? }` → answers the active hard-wall question through the same pending-question channel used by the console. |
| `POST /api/runs/:id/kill` | `{ agentID }` → F15 operator shutdown, cascading the subtree (unknown/already-dead → `409`). |
| `GET /api/runs/:id/flags` | The operator flag queue: `{ flag?, pending, rejected }` (reads work for ended runs too). |
| `POST /api/runs/:id/flags/accept` | `{ recordId }` → confirm a pending candidate: sets the flag and halts the run (`409` when unknown). |
| `POST /api/runs/:id/flags/reject` | `{ recordId, reason? }` → void the candidate (default reason `no reason given`) and wake its author. |
| `POST /api/runs/:id/budgets` | Budget overrides → re-resolved, effective next admission. |
| `POST /api/runs/:id/abort` | Root `AbortController` — the run ends aborted. |
| `GET /api/settings` | Effective `ze-agentdev.json` (+ path, problems). |
| `PUT /api/settings` | Validate + atomically rewrite `ze-agentdev.json` (keeps `.bak`). |
| `GET /api/skills` | The user skill index (+ diagnostics). |
| `GET /api/skills/:name` | One skill body. |
| `GET /api/chat/sessions` | Chat session list (title + last activity). |
| `POST /api/chat/sessions` | Create an empty chat session → `201 { id }`. |
| `GET /api/chat/sessions/:id/messages` | Normalized chat history. |
| `POST /api/chat/sessions/:id/messages` | Send `{ text }` → SSE frames (`text`/`thinking`/`tool_start`/`tool_end`/`done`/`error`). |
| `POST /api/chat/sessions/:id/stop` | Abort the session's current turn. |
| `DELETE /api/chat/sessions/:id` | Delete the session and its JSONL file. |
| `GET /api/platform` | Coordinator state: model route, challenge progress, container state, solver stages, run history, and events. |
| `POST /api/platform/start` | Start platform synchronization, environment preparation, solver dispatch, and flag submission. |
| `POST /api/platform/stop` | Stop future polling and dispatch without deleting existing runs. |
| `POST /api/platform/sync` | Immediately synchronize challenge progress, statements, and container state. |
| `GET /api/platform/exercises/:id` | Read one challenge's current coordinator state. |
| `POST /api/platform/exercises/:id/hint` | Explicitly buy/fetch a score-bearing hint and steer it into the active run. |
| `POST /api/platform/exercises/:id/start\|pause\|resume\|close\|restart` | Control one challenge workflow. |

---

## 10. Run Artifacts

Every run lives in `<worktree>/.ctf/<runID>/`:

```
forest.json                          # run manifest (budgets, tree list, flag, operator flag queue)
trees/<root>/blackboard.json         # the tree's full record set (evidence, dead ideas + reasons, revivals)
trees/<root>/agents/<agentID>.json   # per-agent state
trees/<root>/sessions/*.jsonl        # each agent's persistent harness session (replay/forensics)
writeup.md                           # the terminal report
exploit/  mirror/  source/  local-lab/   # agent artifact categories
```

Blackboards are the audit trail: observations with sources, claims with
evidence refs, ideas with `alive`/`dead` status and their `death` reason, and
every user revival. History runs are read-only for the UI; they are never
auto-resumed (revival of an archived tree's seed is your call, via `revive`).

---

## 11. Docker — the Attack Image

`ze-agent-attack:latest` = Kali Rolling toolchain (nmap, ffuf, sqlmap, nikto,
hydra, john/hashcat, pwntools, impacket, gdb, binwalk, msfconsole, openvpn…)
+ Node 24 + ze-agent. ### Compose quickstart (attack + labs, one network)

The workspace root ships `docker-compose.yml` (agent + labs + `ze-net`) and
`workspace/ze-agentdev.json` (prefilled, credentials left to you):

```bash
docker compose up -d                    # agent + winnable lab
docker compose up -d --profile hard     # + dead-ends lab
# browser → http://127.0.0.1:4317 — enter the bearer token when prompted
#   (default ZE_WEB_TOKEN: ze-local-ctf-2026-change-me; set your own)
docker compose down                     # runs stay in ./workspace/.ctf
```

Posture: the supervisor binds `0.0.0.0` inside the container (port publishing
works on any Docker host, not just Docker Desktop), the app enforces the
bearer token on every `/api/*` call, and the host publishes to `127.0.0.1`
only — the LAN cannot reach the plane.

Rebuild after code changes:

```bash
sh packages/ze-agent/scripts/pack-attack-deps.sh
sh packages/ze-agent/scripts/fetch-wsrx.sh   # vendors the wsrx CLI tarball (one-time per machine)
docker build -t ze-agent-attack -f packages/ze-agent/Dockerfile.attack packages/ze-agent
```

Run against a target, mounting only the workspace:

```bash
docker run --rm -it --cap-add NET_RAW --cap-add NET_ADMIN \
  -v "$PWD:/workspace" -w /workspace \
  ze-agent-attack --serve                    # or: ze-agent-attack --target <url>
```

- **VPN ranges (HTB/THM):** run openvpn **inside** the container —
  add `--device /dev/net/tun` (the caps above are already required by nmap).
- **Reverse shells:** publish the listener port, `-p 9000:9000`, and give
  targets the **host** IP as the callback address.
- **Credentials:** pass via the mounted `ze-agentdev.json` or `-e ZE_KIMI_TOKEN`;
  never bake tokens into the image.

---

## 12. Sharing ze-agent

| Way | You send | Recipient needs |
| --- | --- | --- |
| Binary | `ze-agent(.exe)` + `ze-agentdev.example.json` | Rename the example to `ze-agentdev.json`, fill **their own** credentials; optional `~/.ze-agent/skills/`. Then `ze-agent --serve`. |
| Docker image | `docker save ze-agent-attack \| gzip > ze-agent-attack.tar.gz` | `docker load`, then `docker run … ze-agent-attack --serve`. Full toolchain included. |

Three rules for recipients: use **your own** credentials (never share tokens);
run against authorized targets only, in a container or a dedicated machine
(ze-agent has no sandbox — the scope hook is a compliance gate, not a
sandbox); change `webPort` when running several instances on one host.

---

## 13. Safety, Scope & Compliance

- **Authorized targets only.** The intake makes scope explicit and confirmed;
  generated ideas may not invent new targets, and a `tool_call` policy hook
  blocks agent commands whose hosts fall outside the confirmed scope
  (domains, IPs, CIDRs — subdomains of an allowed host pass).
- **No sandbox.** ze-agent executes tools with the launching user's
  permissions. For live targets use the attack container or a dedicated,
  disposable machine.
- **Blackboard integrity.** Agents never read or write `.ctf/` files (blocked
  by the same hook); the orchestrator is the only writer.
- **Flag proof matches the challenge mode.** A Target requires remote proof;
  no Target requires local command output. Placeholder flags never qualify,
  and the terminal phase re-verifies before reporting success.
- **Network exposure.** The web plane binds `127.0.0.1` by default; anything
  beyond requires an explicit host flag plus a ≥16-char bearer token.

---

## 14. Troubleshooting & FAQ

**`no live model configured`** — no token found. Set `credentials`/`token` in
`ze-agentdev.json` (or `ZE_KIMI_TOKEN`), check `baseUrl`, and confirm the
credentials file is not expired.

**A run sits idle with no new records** — a stalled chain is woken by the
patrol automatically (up to ~`patrolIntervalSec`). You can also wake a
specific agent manually: Console input `wake t1/a2`, or the wake form.

**A branch is burning budget on a dead end** — shut it down: CLI or Console
input `kill t1/a2`, or the shutdown form beside the wake form on the forest
page (asks for confirmation). The kill cascades through the whole subtree and
aborts in-flight turns; `revive` brings any killed record back individually.

**`parse failure` / salvage retries in the log** — a turn that ends without
`submit_turn_result` receives one same-session nudge. Timeout/provider
failures retry in the same harness after best-effort compaction
(`maxAgentRespawns`), preserving partial work. A final failure starts fresh
only on a later turn.

**`circuit open` when waking an agent** — the agent reached
`maxConsecutiveAgentFailures` (default 3). It stays alive-but-blocked and is
excluded from patrol wake suggestions. Plant another tree or revive a dead
idea with new direction; a successful later turn resets the counter.

**`submit_turn_result` reports rejected entries** — correct the listed
collection/index reasons and resubmit in the same turn. The third submit ends
the turn and keeps any valid entries from the last payload.

**Port already in use on 4317** — another ze-agent holds the web port; set a
different `webPort` (config or `ze-agentdev.json`).

**Windows notes** — Git Bash works fine; `sleep`-style commands are
PowerShell-compatible; 9p-mounted workspaces use direct-write blackboard
saves by design.

**A wrong idea died** — that is what `revive` is for: `revive <recordID>
<reason>` from the CLI, the Console input line, or the dead card's button.
Revival never cascades and is listed in the final writeup.

**Where are tokens stored?** Only in your `ze-agentdev.json` (`token`) or the
credentials file it points to — never in run artifacts, blackboards, or the
binary.

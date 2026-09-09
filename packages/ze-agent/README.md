# 澤agent

`ze-agent` is a dedicated CTF agent for Web, Pwn, RE, Crypto, and Misc challenges,
built around a recursive Tree-GoT forest. The binary boots directly into challenge
intake; it does not expose the
coding assistant modes, extension manager, package manager, RPC mode, or session
UI inherited from the original fork.

**📖 User Manual: [English](docs/USER_MANUAL.md) · [中文](docs/USER_MANUAL.zh-CN.md)**

## Run

```bash
npx tsx src/cli.ts --category web --description "Audit the local challenge" --target http://127.0.0.1:8080
```

The intake confirms the direction, required description, optional target,
additional scope, constraints, and budgets before creating `.ctf/<runID>/`.
Leave Target empty for a local/offline challenge; network access is then denied.

## Web control plane

The resident supervisor has explicit `normal` and `platform` operating modes. Normal mode keeps ordinary model and Skill settings focused on single challenges and pentest tasks. Mixed platform mode moves the Platform Skill, platform API, platform-model gateway, and Campaign controls into **混合赛题**; only settings relevant to the selected mode are shown.

In mixed platform mode, one deterministic coordinator owns the platform AccessKey, discovers challenges and notices, starts environments, downloads attachments, and submits evidence-gated candidates. Every challenge is an isolated run with `maxTrees: 1`; challenge agents never receive the AccessKey or call platform APIs. Stopping a Campaign immediately exposes a primary **启动 Campaign** action.

Each exercise has independent lifecycle controls. **Pause** lets in-flight work settle, freezes new scheduling, and resumes the same run. **Terminate** aborts that run permanently and marks the exercise closed; only an explicit restart creates a new run. `platform.maxConcurrentExercises` (1–32, default 2) controls how many exercise runs may remain active or paused at once.

Platform model traffic uses the user-selected model and `baseUrlMode` (`base` or `exact`). Campaign state stores challenge/run IDs and candidate hashes, not platform/model secrets or plaintext flags.

Platform Skills can be imported as existing `SKILL.md` files or generated as editable drafts from uploaded API documentation. Generation uses the separately configured platform model without sending platform or model credentials in the prompt. The draft must pass the restricted manifest parser; unresolved fields require explicit operator confirmation before installation.

The embedded control plane is opt-in (`--web`, or implicitly via
`--web-intake` / `--web-host`) and binds to `127.0.0.1:4317` by default:

```bash
npx tsx src/cli.ts --web --category web --description "Audit the local challenge" --target http://127.0.0.1:8080
```

Open the printed URL to browse runs, watch the forest event stream, inspect
trees and agent transcripts, browse artifacts, revive dead ideas, wake
stalled agents, adjust budgets, or abort the run.

Use browser-driven intake when the scope confirmation should happen in the
web UI (implies `--web`):

```bash
npx tsx src/cli.ts --web-intake --category web --description "Audit the local challenge" --target http://127.0.0.1:8080
```

Binding outside localhost is intentionally explicit and requires a bearer
token of at least 16 characters (implies `--web`):

```bash
npx tsx src/cli.ts --web-host 0.0.0.0 --web-token <strong-random-token> --target <authorized-target>
```

## Configuration

On first boot ze-agent seeds `~/.ze-agent/ze-agent.json` with safe defaults
when no config exists anywhere (never credentials — add those yourself);
edit it directly or via the settings page. `ze-agent.json` may define budgets
and role models:

```json
{
  "budgets": {
    "maxTrees": 4,
    "maxDepth": 10,
    "maxNodesPerTree": 12,
    "maxTotalNodes": 32,
    "maxIdeasPerTurn": 3,
    "maxRefillsPerIdea": 2,
    "maxConcurrentAgents": 4,
    "agentTurnTimeoutSec": 240,
    "maxAgentToolCallsPerTurn": 6,
    "maxAutoContinuations": 2,
    "maxAgentRespawns": 2,
    "maxConsecutiveAgentFailures": 3,
    "patrolIntervalSec": 30,
    "mainReconTimeoutSec": 90,
    "mainReconMaxToolCalls": 6,
    "mainReconCommandTimeoutSec": 30,
    "mainRouteTimeoutSec": 30
  },
  "mainModel": "kimi/k3",
  "treeModel": "kimi/k3",
  "verifyModel": "kimi/k3",
  "model": "k3",
  "baseUrl": "https://api.kimi.com/coding",
  "credentials": "C:/Users/you/.kimi-code/credentials/kimi-code.json",
  "webPort": 4317
}
```

CLI `--budget key=value` overrides the file. Model/API precedence is CLI
`--model` > config > `ZE_*` env > built-in defaults: `model` is the default
for all roles while the three role settings override it per role; `baseUrl`
picks the endpoint; `token` (direct) or `credentials` (a JSON file with an
`access_token`) authenticates — prefer `credentials` over committing a raw
token into a config file. The current live wiring is Kimi-compatible only;
adapter supports the Kimi-compatible endpoint only; configure credentials with
`ZE_KIMI_TOKEN` or `ZE_KIMI_CREDENTIALS` and optionally `ZE_BASE_URL`.

For gateways whose URL is already the complete request endpoint, set
`baseUrlMode` to `"exact"` (or `ZE_BASE_URL_MODE=exact`). The selected `api`
still controls OpenAI-vs-Anthropic payload and response semantics, but no path
suffix is appended to `baseUrl`.

## Artifacts

Each confirmed run writes blackboards, durable agent sessions, artifacts, and a
terminal `writeup.md` below `.ctf/<runID>/`.

## Pentest collaboration model

Pentest runs keep the recursive execution trees isolated: agents do not receive
another tree's observations, claims, plans, or free-form reasoning. Cross-tree
collaboration happens only through evidence-backed structured facts (`asset`,
`service`, `finding`, `access`, `route`, `credential`, `session`). Unknown
payload fields are rejected, so notes, plans, and reasoning cannot be smuggled
through facts. Content-identical facts remain deduplicated while retaining each
tree's independent evidence source. The orchestrator injects the bounded global
fact registry into later turns and projects it as an asset attack graph. The web
Graph page therefore shows two separate models: the asset graph for shared
campaign knowledge and the forest graph for agent execution lineage.

The engine also keeps a canonical target/service work ledger with leases,
penetration phases, semantic attempt fingerprints, and evidence-backed negative
coverage. Equivalent scans and exploit attempts are shared across trees instead
of being repeated under different command spelling. Reusable footholds live in
a per-run managed-session registry; credential material is AES-256-GCM encrypted
and only exposed through short-lived host-injected capabilities, while forest
facts contain opaque references only.

## Pentest Container Boundary

Pentest runs started directly on a host default to required Docker command
isolation. The command sandbox reuses the complete attack runtime rather than
maintaining a second, reduced tool image. Build the attack image before
launching a pentest campaign:

```bash
docker build -f Dockerfile.attack -t ze-agent-attack:latest .
```

The boundary mounts the project read-only at `/workspace`, gives each role an
isolated writable `/work`, overrides the image entrypoint with `/bin/bash`,
drops Linux capabilities, restores only `NET_RAW` and `NET_ADMIN` for targeted
pentest work, enables `no-new-privileges`, applies PID/CPU/memory limits, and
never uses host networking.

The root `docker-compose.yml` already runs ze-agent inside that attack image,
so it sets `ZE_CONTAINER_MODE=off`: the outer container is the execution
boundary. This avoids mounting the host Docker socket or attempting unreliable
nested bind mounts. Configuration for host-launched ze-agent:

- `ZE_CONTAINER_IMAGE` — image name (default `ze-agent-attack:latest`).
- `ZE_CONTAINER_MODE=required|off` — pentest defaults to `required`; `off` is
  appropriate when an outer container already provides the boundary, otherwise
  it is an explicit operator risk acceptance.
- `ZE_CONTAINER_MEMORY_MB`, `ZE_CONTAINER_CPUS`, `ZE_CONTAINER_PIDS` — resource
  limits.

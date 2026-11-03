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

The resident supervisor has explicit `normal` and `platform` operating modes. Normal mode keeps ordinary model and Skill settings focused on single challenges and pentest tasks. Platform mode offers TSec Benchmark and Slab Match under **平台调度**; choose the platform in Settings and restart the supervisor after saving.

In platform mode, one deterministic coordinator owns the `BENCHMARK_TOKEN`, polls challenge discovery, progress, statement changes, and container state, starts environments, and submits candidates. A challenge begins with one focused GoT solver: it ranks several plausible directions, attacks the strongest one first, and may create children only for bounded downstream work. If that run ends unresolved, the coordinator automatically launches the original full multi-agent forest. Challenge agents never receive the benchmark token or call platform APIs. A score-bearing Hint is fetched only after explicit operator confirmation.

Each exercise has independent lifecycle controls. **Pause** lets in-flight work settle, freezes new scheduling, and resumes the same run. **Terminate** aborts that run permanently and closes its container; only an explicit restart creates a new run. `platform.maxConcurrentExercises` (1–3, default 3) follows the benchmark's active-container limit.

The dedicated model gateway is optional. TSec uses `platformModel` when set. Slab Match uses `platform.useGateway` and `platform.gatewayUrl`; the switch defaults to off, so solver runs use the ordinary model API. Enabling it replaces only the model URL and preserves the configured model, URL mode, and model API key. The Slab Match AccessKey is sent only to `/slab-match/api/v1/agent` requests. Coordinator state stores challenge/run IDs, solver-stage history, candidate hashes, and monitoring events, not platform/model secrets or plaintext flags.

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

On first boot ze-agent seeds `~/.ze-agent/ze-agentdev.json` with safe defaults
when no config exists anywhere (never credentials — add those yourself);
edit it directly or via the settings page. `ze-agentdev.json` may define budgets
and role models:

```json
{
  "budgets": {
    "maxTrees": 6,
    "maxDepth": 5,
    "maxNodesPerTree": 16,
    "maxTotalNodes": 48,
    "maxIdeasPerTurn": 3,
    "maxRefillsPerIdea": 2,
    "maxConcurrentAgents": 6,
    "agentTurnTimeoutSec": 600,
    "maxAgentRespawns": 2,
    "maxConsecutiveAgentFailures": 3,
    "patrolIntervalSec": 120,
    "mainReconMaxToolCalls": 12,
    "mainReconCommandTimeoutSec": 90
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

Minimal TSec Benchmark coordinator configuration (the token and VPN details are
issued with the benchmark task):

```json
{
  "mode": "platform",
  "platform": {
    "baseUrl": "https://benchmark.example",
    "benchmarkToken": "<BENCHMARK_TOKEN>",
    "pollIntervalSec": 30,
    "maxConcurrentExercises": 3,
    "autoStartEnvironments": true
  }
}
```

This form inherits the default model above. Add `platformModel` only when the
coordinator's solver runs must use a separate gateway.

Minimal Slab Match configuration (the gateway is off by default):

```json
{
  "mode": "platform",
  "platform": {
    "provider": "slab-match",
    "baseUrl": "https://match.example",
    "accessKey": "<AGENT_ACCESS_KEY>",
    "useGateway": false
  }
}
```

To use its model gateway, set `useGateway` to `true` and copy the full console
URL into `platform.gatewayUrl`. Configure the model and its API key in the
normal model settings; do not use the platform AccessKey as the model key.

OpenCode Go has a dedicated adapter. Select **OpenCode Go** in Settings (or set
`"api": "opencode-go"`), provide an OpenCode API key, and use a model from the
bundled OpenCode Go catalog, for example:

```json
{
  "model": "deepseek-v4.1-flash",
  "api": "opencode-go",
  "token": "<OPENCODE_API_KEY>"
}
```

Leave `baseUrl` empty for the normal OpenCode Go service: the adapter chooses
the model's messages, chat/completions, or responses endpoint automatically.
For an explicit Console endpoint, set `baseUrl` to the full request URL and
`baseUrlMode` to `"exact"` (for example,
`https://opencode.ai/inference/go/openai/v1/chat/completions` for
`deepseek-v4.1-flash`). The adapter also sends ze-agent's own User-Agent and a
stable `x-opencode-session` for each agent conversation. The same adapter is
available inside the optional `platformModel` object.

CLI `--budget key=value` overrides the file. Model/API precedence is CLI
`--model` > config > `ZE_*` env > built-in defaults: `model` is the default
for all roles while the three role settings override it per role; `baseUrl`
picks the endpoint; `token` (direct) or `credentials` (a JSON file with an
`access_token`) authenticates — prefer `credentials` over committing a raw
token into a config file. Generic `anthropic` and `openai` adapters accept
custom gateways; `opencode-go` uses the bundled OpenCode Go model catalog and
its required session identity protocol. Credentials may also come from
`ZE_KIMI_TOKEN` or `ZE_KIMI_CREDENTIALS`, with `ZE_BASE_URL` as an optional
generic-endpoint override.

For gateways whose URL is already the complete request endpoint, set
`baseUrlMode` to `"exact"` (or `ZE_BASE_URL_MODE=exact`). The selected `api`
still controls OpenAI-vs-Anthropic payload and response semantics, but no path
suffix is appended to `baseUrl`.

## Artifacts

Each confirmed run writes blackboards, durable agent sessions, artifacts, and a
terminal `writeup.md` below `.ctf/<runID>/`.

## Pentest collaboration model

All execution trees contribute to a unified run blackboard. Each agent receives
a bounded projection of evidence, supported conclusions, notes, and flag records
from the other trees, while lineage, refill ownership, and immutable record
authorship remain tree-local. Pentest structured facts (`asset`, `service`,
`finding`, `access`, `route`, `credential`, `session`) still build the global
asset attack graph with evidence-source tracking. The web Graph page therefore
shows both shared campaign knowledge and the forest's execution lineage.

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

# 澤agent

`ze-agent` is a dedicated CTF agent built around a recursive Tree-GoT forest.
The binary boots directly into authorized-target intake; it does not expose the
coding assistant modes, extension manager, package manager, RPC mode, or session
UI inherited from the original fork.

**📖 User Manual: [English](docs/USER_MANUAL.md) · [中文](docs/USER_MANUAL.zh-CN.md)**

## Run

```bash
npx tsx src/cli.ts --target http://127.0.0.1:8080
```

The intake confirms the target, additional scope, constraints, and budgets
before creating `.ctf/<runID>/`.

## Web control plane

The embedded control plane is opt-in (`--web`, or implicitly via
`--web-intake` / `--web-host`) and binds to `127.0.0.1:4317` by default:

```bash
npx tsx src/cli.ts --web --target http://127.0.0.1:8080
```

Open the printed URL to browse runs, watch the forest event stream, inspect
trees and agent transcripts, browse artifacts, revive dead ideas, wake
stalled agents, adjust budgets, or abort the run.

Use browser-driven intake when the scope confirmation should happen in the
web UI (implies `--web`):

```bash
npx tsx src/cli.ts --web-intake --target http://127.0.0.1:8080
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
    "maxDepth": 5,
    "maxNodesPerTree": 16,
    "maxTotalNodes": 48,
    "maxIdeasPerTurn": 3,
    "maxRefillsPerIdea": 2,
    "maxConcurrentAgents": 3,
    "agentTurnTimeoutSec": 600,
    "maxAgentRespawns": 2,
    "maxConsecutiveAgentFailures": 3,
    "patrolIntervalSec": 120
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

## Artifacts

Each confirmed run writes blackboards, durable agent sessions, artifacts, and a
terminal `writeup.md` below `.ctf/<runID>/`.

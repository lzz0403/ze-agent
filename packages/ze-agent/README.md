# 澤agent

`ze-agent` is a dedicated CTF agent built around a recursive Tree-GoT forest.
The binary boots directly into authorized-target intake; it does not expose the
coding assistant modes, extension manager, package manager, RPC mode, or session
UI inherited from the original fork.

## Run

```bash
npx tsx src/cli.ts --target http://127.0.0.1:8080
```

The intake confirms the target, additional scope, constraints, and budgets
before creating `.ctf/<runID>/`.

## Configuration

`ze-agent.json` may define budgets and role models:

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
    "patrolIntervalSec": 120
  },
  "mainModel": "kimi/k3",
  "treeModel": "kimi/k3",
  "verifyModel": "kimi/k3"
}
```

CLI `--budget key=value` overrides the file. CLI `--model` supplies the default
for all roles, while the three role settings override it. The current live
adapter supports the Kimi-compatible endpoint only; configure credentials with
`ZE_KIMI_TOKEN` or `ZE_KIMI_CREDENTIALS` and optionally `ZE_BASE_URL`.

## Artifacts

Each confirmed run writes blackboards, durable agent sessions, artifacts, and a
terminal `writeup.md` below `.ctf/<runID>/`.

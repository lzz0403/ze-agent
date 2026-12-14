# Ze Agent

English | [中文](README.zh.md)

Ze Agent is a CTF solving system built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It keeps the native DSH Web UI and adds a dedicated competition page, question workspaces, attack experts, and platform adapters. The built-in `cyber-arena` adapter implements the Cyber Arena `arena-agent/1` Challenges API.

## Architecture

```mermaid
flowchart TB
    UI["DSH Web UI / 原生网页"] --> SOLO["Single question / 单题"]
    UI --> CONTEST["Competition / 比赛"]
    CONTEST --> ADAPTER["Platform adapter / 平台适配器"]
    ADAPTER --> COORD["Coordinator / 比赛调度器"]
    SOLO --> A["Attack expert A / 题目 A 专家"]
    COORD --> A
    COORD --> B["Attack expert B / 题目 B 专家"]
    A --> SUB["Subagents / 子 Agent"]
    A --> WA["Workspace A / 题目 A 工作区"]
    SUB --> WA
    B --> WB["Workspace B / 题目 B 工作区"]
```

Each question has its own workspace. Its lead expert and subagents work directly in that workspace root; no per-agent worktree is created. In single-question mode the lead expert coordinates the question. In competition mode a contest coordinator discovers challenges through the selected adapter and starts a lead expert for each question. The [CTF package reference](packages/ctf/ctf/README.md) describes state and extension points.

<a id="run"></a>

## Run

The Cyber Arena image is the packaged entry point. Build it from this checkout:

```sh
docker build -f Dockerfile.cyber-arena -t ze-agent:cyber-arena .
```

On Cyber Arena, supply the image and a model credential. The platform injects `ARENA_SOLVER_BASE_URL` and `BENCHMARK_TOKEN`; the image waits for that API, then starts competition coordination automatically. It stores DSH data in `/data/.zeagent` and question workspaces under `/workspace/contest`. See the [Cyber Arena deployment guide](deploy/cyber-arena/README.md) for the environment table and local examples.

To start only the Web UI locally, without platform auto-start:

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e ZE_CTF_AUTO_START_PLATFORM= \
  -e ZE_CTF_AUTO_START_WORKSPACE= \
  -e ZE_WEB_HOST=auto \
  ze-agent:cyber-arena
```

Open `http://127.0.0.1:3000`. The competition page lets you select a platform and start coordination through the UI. A local question can instead be started in its own workspace Session. Platform credentials remain on the Host side and are not placed in model prompts.

## Deployment controls

| Variable | Purpose |
| --- | --- |
| `DEEPSEEK_API_KEY` | Model API credential; inject at runtime. |
| `DEEPSEEK_BASE_URL` | Optional provider endpoint, for example `https://api.deepseek.com/anthropic` for the Anthropic-compatible route. |
| `DSH_PERMISSION_MODE` | DSH sandbox mode; use `danger-full-access` when the container sandbox backend cannot enforce `workspace-write`. |
| `ZE_CTF_DISABLED_TOOLS` | Model tools removed for platform policy; the image defaults to `web_search`. |
| `ZE_CTF_RUNTIME_LOGS` | Runtime Agent, model and tool diagnostics; enabled in the image. |

The container's file mounts and runtime permissions still apply when DSH uses `danger-full-access`. Competition startup currently assigns an expert to every discovered question, so large contests can generate substantial parallel model traffic and repeated context tokens.

<a id="run-from-source"></a>

## Development and attribution

This repository is a Ze Agent adaptation of DeepSeek Harness. For source development use `pnpm install`, `pnpm run build`, and the [DSH development guide](docs/development.md). The [architecture reference](docs/architecture.md) covers the underlying plugin system. DeepSeek Harness and Ze Agent are distributed under the [MIT License](LICENSE); third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

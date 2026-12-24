# Ze Agent

English | [中文](README.zh.md)

Ze Agent is a CTF solving system built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It keeps the native DSH Web UI and adds a dedicated competition page, question workspaces, attack experts, and platform adapters. Built-in adapters support Cyber Arena's `arena-agent/1` API, the TSecBench task API, and remote CTF² / DASCTF Agent competitions.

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

Build the carrier for the target platform:

```sh
docker build -f Dockerfile.cyber-arena -t ze-agent:cyber-arena .
docker build -f Dockerfile.tsecbench -t ze-agent:tsecbench .
```

On a hosted platform, supply its image and a model credential. The carrier reads the platform-injected connection variables, waits for the challenge API, and starts competition coordination automatically. It stores DSH data in `/data/.zeagent` and question workspaces under `/workspace/contest`. See the [Cyber Arena](deploy/cyber-arena/README.md) and [TSecBench](deploy/tsecbench/README.md) deployment guides.

To start only the Web UI locally, without platform auto-start:

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e ZE_CTF_AUTO_START_PLATFORM= \
  -e ZE_CTF_AUTO_START_WORKSPACE= \
  -e ZE_WEB_HOST=auto \
  ze-agent:tsecbench
```

Open `http://127.0.0.1:3000`. The competition page lets you select a platform and start coordination through the UI. TSecBench exposes manual Base URL and Token fields when no hosted values were injected; the Host keeps them in memory and never places them in model prompts or durable contest state. CTF² uses a remote Agent token connection without an image upload; see the [CTF² connection guide](deploy/ctf2/README.md). A local question can instead be started in its own workspace Session.

## Deployment controls

| Variable | Purpose |
| --- | --- |
| `MODEL_PROVIDER` | Model provider: `deepseek` or `opencode` (OpenCode Go). |
| `MODEL_BASE_URL` | Endpoint for the selected provider. |
| `MODEL_API_KEY` | Model credential; inject at runtime. |
| `MODEL_ID` | Model id served by the selected provider. |
| `DSH_PERMISSION_MODE` | DSH sandbox mode; use `danger-full-access` when the container sandbox backend cannot enforce `workspace-write`. |
| `ZE_CTF_DISABLED_TOOLS` | Model tools removed for platform policy; the image defaults to `web_search`. |
| `ZE_CTF_RUNTIME_LOGS` | Runtime Agent, model and tool diagnostics; enabled in the image. |

The container's file mounts and runtime permissions still apply when DSH uses `danger-full-access`. Competition scheduling shares parent/child time and steps, with coordinator review at thresholds; connected platform quotas can further limit concurrency. Adjust limits in the competition page; see the [scheduling reference](packages/ctf/ctf/README.md#budgeted-scheduling).

<a id="run-from-source"></a>

## Development and attribution

This repository is a Ze Agent adaptation of DeepSeek Harness. For source development use `pnpm install`, `pnpm run build`, and the [DSH development guide](docs/development.md). The [architecture reference](docs/architecture.md) covers the underlying plugin system. DeepSeek Harness and Ze Agent are distributed under the [MIT License](LICENSE); third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

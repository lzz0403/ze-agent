# Ze Agent

[English](README.md) | 中文

Ze Agent 是基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 CTF 解题系统。它保留 DSH 原生 Web UI，增加独立的比赛页面、题目工作区、攻击专家和平台适配器。内置适配器支持 Cyber Arena 的 `arena-agent/1` API、TSecBench 任务 API，以及远程连接的 CTF² / DASCTF Agent 比赛。

## 整体架构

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

每道题拥有独立的工作区；主攻击专家和子 Agent 直接使用该工作区根目录，不为每个 Agent 再建 worktree。单题模式由主攻击专家调度解题；比赛模式由比赛调度器经所选适配器发现题目，并为每题启动主攻击专家。状态与扩展点见 [CTF 包说明](packages/ctf/ctf/README.zh.md)。

<a id="run"></a>

## 启动

按目标平台构建对应镜像：

```sh
docker build -f Dockerfile.cyber-arena -t ze-agent:cyber-arena .
docker build -f Dockerfile.tsecbench -t ze-agent:tsecbench .
```

上传到托管平台时提供对应镜像和模型凭据。镜像读取平台注入的连接变量、等待题目 API 就绪，然后自动启动比赛调度。DSH 数据保存在 `/data/.zeagent`，题目工作区位于 `/workspace/contest`。环境变量和示例见 [Cyber Arena](deploy/cyber-arena/README.zh.md) 与 [TSecBench](deploy/tsecbench/README.zh.md) 部署指南。

只在本地启动 Web UI、不自动启动平台比赛：

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e ZE_CTF_AUTO_START_PLATFORM= \
  -e ZE_CTF_AUTO_START_WORKSPACE= \
  -e ZE_WEB_HOST=auto \
  ze-agent:tsecbench
```

打开 `http://127.0.0.1:3000`。比赛页面可选择平台并通过 UI 启动调度；如果没有托管环境注入值，TSecBench 会显示可手填的 Base URL 和 Token。Host 只在内存中保存这些信息，不让其进入模型提示词或持久化比赛状态。CTF² 使用远程 Agent Token 连接，无需上传镜像，详见 [CTF² 连接指南](deploy/ctf2/README.zh.md)。本地单题可在独立工作区 Session 中启动。

## 部署控制

| 变量 | 用途 |
| --- | --- |
| `MODEL_PROVIDER` | 模型供应商：`deepseek` 或 `opencode`（OpenCode Go）。 |
| `MODEL_BASE_URL` | 所选供应商的模型端点。 |
| `MODEL_API_KEY` | 模型凭据，运行时注入。 |
| `MODEL_ID` | 所选供应商提供的模型 ID。 |
| `DSH_PERMISSION_MODE` | DSH 沙箱模式；容器无法执行 `workspace-write` 沙箱时使用 `danger-full-access`。 |
| `ZE_CTF_DISABLED_TOOLS` | 按平台规则移除模型工具；镜像默认禁用 `web_search`。 |
| `ZE_CTF_RUNTIME_LOGS` | Agent、模型与工具运行诊断；镜像默认开启。 |

即使 DSH 设置为 `danger-full-access`，容器自身的文件挂载和运行权限仍然生效。比赛调度共享父子 Agent 的时间和步数，达到阈值先由主 Agent 复审，已连接平台的配额还可以进一步限制并发。可在比赛页面调整限制，详见[调度参考](packages/ctf/ctf/README.zh.md#budgeted-scheduling)。

<a id="run-from-source"></a>

## 开发与来源

本仓库是基于 DeepSeek Harness 的 Ze Agent 适配版本。源码开发可运行 `pnpm install` 和 `pnpm run build`，参见 [DSH 开发指南](docs/development.zh.md)。底层插件系统见 [架构参考](docs/architecture.zh.md)。DeepSeek Harness 与 Ze Agent 采用 [MIT 许可证](LICENSE)；第三方许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

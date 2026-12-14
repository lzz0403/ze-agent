# Ze Agent

[English](README.md) | 中文

Ze Agent 是基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 CTF 解题系统。它保留 DSH 原生 Web UI，增加独立的比赛页面、题目工作区、攻击专家和平台适配器。内置的 `cyber-arena` 适配器实现了 Cyber Arena 的 `arena-agent/1` Challenges API。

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

Cyber Arena 镜像是已打包的运行入口。在仓库根目录构建：

```sh
docker build -f Dockerfile.cyber-arena -t ze-agent:cyber-arena .
```

上传到 Cyber Arena 时提供镜像和模型凭据。平台注入 `ARENA_SOLVER_BASE_URL` 与 `BENCHMARK_TOKEN`；镜像等待平台 API 就绪后自动启动比赛调度。DSH 数据保存在 `/data/.zeagent`，题目工作区位于 `/workspace/contest`。环境变量和本地示例见 [Cyber Arena 部署指南](deploy/cyber-arena/README.zh.md)。

只在本地启动 Web UI、不自动启动平台比赛：

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e ZE_CTF_AUTO_START_PLATFORM= \
  -e ZE_CTF_AUTO_START_WORKSPACE= \
  -e ZE_WEB_HOST=auto \
  ze-agent:cyber-arena
```

打开 `http://127.0.0.1:3000`。比赛页面可选择平台并通过 UI 启动调度；本地单题可在独立工作区 Session 中启动。平台凭据只保留在 Host 侧，不进入模型提示词。

## 部署控制

| 变量 | 用途 |
| --- | --- |
| `DEEPSEEK_API_KEY` | 模型 API 凭据，运行时注入。 |
| `DEEPSEEK_BASE_URL` | 可选模型端点，例如 Anthropic 兼容路由 `https://api.deepseek.com/anthropic`。 |
| `DSH_PERMISSION_MODE` | DSH 沙箱模式；容器无法执行 `workspace-write` 沙箱时使用 `danger-full-access`。 |
| `ZE_CTF_DISABLED_TOOLS` | 按平台规则移除模型工具；镜像默认禁用 `web_search`。 |
| `ZE_CTF_RUNTIME_LOGS` | Agent、模型与工具运行诊断；镜像默认开启。 |

即使 DSH 设置为 `danger-full-access`，容器自身的文件挂载和运行权限仍然生效。比赛启动时目前会为每道已发现题目分配专家；题目多时可能产生大量并行模型请求和重复上下文 Token。

<a id="run-from-source"></a>

## 开发与来源

本仓库是基于 DeepSeek Harness 的 Ze Agent 适配版本。源码开发可运行 `pnpm install` 和 `pnpm run build`，参见 [DSH 开发指南](docs/development.zh.md)。底层插件系统见 [架构参考](docs/architecture.zh.md)。DeepSeek Harness 与 Ze Agent 采用 [MIT 许可证](LICENSE)；第三方许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

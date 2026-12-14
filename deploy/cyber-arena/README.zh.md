# Cyber Arena 容器部署

[English](README.md) | 中文

此镜像承载 Ze Agent 的 `cyber-arena` 平台适配器。它保留 DeepSeek Harness 原生 Web UI，并在 Host 初始化时启动比赛调度。

## 启动流程

1. Cyber Arena 创建容器，并注入当前尝试的 `ARENA_SOLVER_BASE_URL` 和 `BENCHMARK_TOKEN`。
2. 入口脚本在 `/data/.zeagent` 初始化独立的 DSH 主目录。
3. 入口脚本在限定时间内等待平台 sidecar API 就绪，然后由 `cyber-arena` 适配器发现比赛。
4. Ze Agent 创建一个比赛调度器，再为每道题创建一个攻击专家 Session；攻击专家可以按需分配子 Agent。
5. 每道题使用 `/workspace/contest` 下各自的目录，参与该题的所有 Agent 直接共享同一根目录。

Cyber Arena 协议只提供题目 sidecar 凭据。自动调用模型还需要在部署时注入 `DEEPSEEK_API_KEY`，或另外配置模型提供商。不要把令牌写入镜像。

## 环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `ARENA_SOLVER_BASE_URL` | 必需 | 平台注入的 Cyber Arena sidecar URL |
| `BENCHMARK_TOKEN` | 必需 | 平台注入的当前尝试令牌 |
| `DEEPSEEK_API_KEY` | 无 | DeepSeek 模型凭据 |
| `DEEPSEEK_BASE_URL` | 提供商默认值 | DeepSeek 的 Anthropic 兼容路由可设为 `https://api.deepseek.com/anthropic` |
| `DSH_PERMISSION_MODE` | `workspace-write` | 容器没有可用沙箱后端时设为 `danger-full-access` |
| `ZE_CTF_AUTO_START_PLATFORM` | `cyber-arena` | 平台适配器 ID |
| `ZE_CTF_AUTO_START_WORKSPACE` | `/workspace/contest` | 比赛调度器工作区 |
| `ZE_CTF_AUTO_START_REQUIRED` | `1` | 平台启动失败时退出 |
| `ZE_CTF_AUTO_START_TIMEOUT_MS` | `120000` | 等待 sidecar 就绪及发现、启动的超时时间 |
| `ZE_CTF_DISABLED_TOOLS` | `web_search` | 请求模型前移除的工具名，以逗号或空白分隔 |
| `ZE_CTF_RUNTIME_LOGS` | `1` | 输出 Agent、模型、工具、重试和终止诊断，不输出提示词或参数内容 |
| `DSH_HOME` | `/data/.zeagent` | 独立的运行状态目录 |
| `ZE_WEB_PORT` | `3000` | Web UI 端口 |
| `ZE_WEB_HOST` | 空 | 绑定地址；Docker 端口映射可使用 `auto` |

同时将 `ZE_CTF_AUTO_START_PLATFORM` 和 `ZE_CTF_AUTO_START_WORKSPACE` 设为空字符串，即可只启动 Web UI。不要在不同平台尝试间复用 `/workspace`，除非持久状态确实属于同一次尝试。

Cyber Arena 当前禁用 `web_search`，因此镜像默认同时从攻击专家预设和所有 Agent 继承的工具表中移除它。其他比赛若有不同工具规则，可覆盖 `ZE_CTF_DISABLED_TOOLS`。诊断完成后可将 `ZE_CTF_RUNTIME_LOGS=0`；默认日志包含模型调用计数和终止原因，但不包含提示词、工具参数、工具输出或凭据。

## 本地示例

构建平台镜像：

```sh
docker build -f Dockerfile.cyber-arena -t ze-agent:cyber-arena .
```

启动真实尝试（以下均为占位值）：

```sh
docker run --rm \
  -e ARENA_SOLVER_BASE_URL=http://arena-sidecar:8080 \
  -e BENCHMARK_TOKEN=replace-me \
  -e DEEPSEEK_API_KEY=replace-me \
  -e DEEPSEEK_BASE_URL=https://api.deepseek.com/anthropic \
  -e DSH_PERMISSION_MODE=danger-full-access \
  ze-agent:cyber-arena
```

仅启动 Web UI，地址为 `http://127.0.0.1:3000`：

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e ZE_CTF_AUTO_START_PLATFORM= \
  -e ZE_CTF_AUTO_START_WORKSPACE= \
  -e ZE_WEB_HOST=auto \
  ze-agent:cyber-arena
```

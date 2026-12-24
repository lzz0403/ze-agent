# Cyber Arena 容器部署

[English](README.md) | 中文

此镜像承载 Ze Agent 的 `cyber-arena` 平台适配器。它保留 DeepSeek Harness 原生 Web UI，并在 Host 和平台工具激活后于后台启动比赛调度。

## 启动流程

1. Cyber Arena 创建容器，并注入当前尝试的 `ARENA_SOLVER_BASE_URL` 和 `BENCHMARK_TOKEN`。
2. 入口脚本在 `/data/.zeagent` 初始化独立的 DSH 主目录。
3. 入口脚本在限定时间内等待平台 sidecar API 就绪，然后由 `cyber-arena` 适配器在独立的后台启动任务中发现比赛。
4. Ze Agent 创建一个比赛调度器并将题目排队，默认同时运行三个攻击专家；子 Agent 共享所属题目的预算。
5. 每道题使用 `/workspace/contest` 下各自的目录，参与该题的所有 Agent 直接共享同一根目录。

Cyber Arena 协议只提供题目 sidecar 凭据。所有受支持的模型供应商统一使用四个模型环境变量。不要把平台或模型凭据写入镜像。

## 环境变量

两个平台镜像共享[时间、步数与复审策略](../../packages/ctf/ctf/README.zh.md#budgeted-scheduling)：默认 5 分钟或 60 步触发主 Agent 复审，父子 Agent 共享预算。30 分钟触发深度复审，达到阈值保留环境，明确暂停或换专家后才释放。页面可直接配置，紧急硬上限默认禁用。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `ARENA_SOLVER_BASE_URL` | 必需 | 平台注入的 Cyber Arena sidecar URL |
| `BENCHMARK_TOKEN` | 必需 | 平台注入的当前尝试令牌 |
| `MODEL_PROVIDER` | `deepseek` | `deepseek`、`opencode`、`kimi` 或 `kimi-code`；`opencode` 在内部选择 OpenCode Go |
| `MODEL_BASE_URL` | 供应商默认值 | DeepSeek 默认 `https://api.deepseek.com`；OpenCode 默认使用 Go 的 OpenAI 兼容端点 |
| `MODEL_API_KEY` | 无 | 所选模型供应商的凭据 |
| `MODEL_ID` | 供应商默认值 | DeepSeek 默认 `deepseek-flash`；OpenCode 默认 `glm-5.3` |
| `DSH_PERMISSION_MODE` | `workspace-write` | 容器没有可用沙箱后端时设为 `danger-full-access` |
| `ZE_CTF_AUTO_START_PLATFORM` | `cyber-arena` | 平台适配器 ID |
| `ZE_CTF_AUTO_START_WORKSPACE` | `/workspace/contest` | 比赛调度器工作区 |
| `ZE_CTF_AUTO_START_REQUIRED` | `1` | 要求入口阶段 API 就绪，并将后续启动失败标记为部署错误 |
| `ZE_CTF_AUTO_START_TIMEOUT_MS` | `900000` | 等待 sidecar 就绪及后台发现、分配的超时时间 |
| `ZE_CTF_DISABLED_TOOLS` | `web_search` | 请求模型前移除的工具名，以逗号或空白分隔 |
| `ZE_CTF_RUNTIME_LOGS` | `1` | 输出 Agent、模型、工具、重试和终止诊断，不输出提示词或参数内容 |
| `DSH_HOME` | `/data/.zeagent` | 独立的运行状态目录 |
| `ZE_WEB_PORT` | `3000` | Web UI 端口 |
| `ZE_WEB_HOST` | 空 | 绑定地址；Docker 端口映射可使用 `auto` |

同时将 `ZE_CTF_AUTO_START_PLATFORM` 和 `ZE_CTF_AUTO_START_WORKSPACE` 设为空字符串，即可只启动 Web UI。不要在不同平台尝试间复用 `/workspace`，除非持久状态确实属于同一次尝试。

Cyber Arena 当前禁用 `web_search`，因此镜像默认同时从攻击专家预设和所有 Agent 继承的工具表中移除它。其他比赛若有不同工具规则，可覆盖 `ZE_CTF_DISABLED_TOOLS`。诊断完成后可将 `ZE_CTF_RUNTIME_LOGS=0`；默认日志包含模型调用计数和终止原因，但不包含提示词、工具参数、工具输出或凭据。

后台比赛启动达到超时时间时，Host 与 `ze-ctf` 工具仍保持激活；运行日志会输出 `service remains active`，不会卸载插件或停止已经创建的攻击专家。Cyber Arena 的 GET 读取遇到短暂网络错误、限流或网关故障时最多重试三次；启动、提交、关闭和结束等有副作用的请求绝不会自动重放。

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
  -e MODEL_PROVIDER=deepseek \
  -e MODEL_BASE_URL=https://api.deepseek.com \
  -e MODEL_API_KEY=replace-me \
  -e MODEL_ID=deepseek-flash \
  -e DSH_PERMISSION_MODE=danger-full-access \
  ze-agent:cyber-arena
```

使用 OpenCode Go 时，平台变量保持不变，只替换这四个模型变量：

```sh
-e MODEL_PROVIDER=opencode \
-e MODEL_BASE_URL=https://opencode.ai/inference/go/openai/v1 \
-e MODEL_API_KEY=replace-me \
-e MODEL_ID=glm-5.3
```

仅启动 Web UI，地址为 `http://127.0.0.1:3000`：

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e ZE_CTF_AUTO_START_PLATFORM= \
  -e ZE_CTF_AUTO_START_WORKSPACE= \
  -e ZE_WEB_HOST=auto \
  ze-agent:cyber-arena
```

页面中的 **预算与调度 → 载入调度配置 → 保存并应用** 可以调整每个比赛工作区的预算、并发和熔断，无须重启容器或修改环境变量。保存后保留原有消耗；详情见[调度配置](../../packages/ctf/ctf/README.zh.md#budgeted-scheduling)。

Kimi 开放平台使用以下统一变量；模型 ID 必须是所选服务实际提供的 ID：

```sh
-e MODEL_PROVIDER=kimi \
-e MODEL_BASE_URL=https://api.moonshot.cn/v1 \
-e MODEL_API_KEY=replace-me \
-e MODEL_ID=kimi-k3.1-pro
```

如果填入官方 `https://api.kimi.com/coding/`（或 `.ai` 域名），启动入口与供应商配置会自动补为 `/coding/v1`。当前适配器使用 OpenAI Chat Completions；直接请求 `/coding/chat/completions` 会返回 404。自定义网关地址按原样保留。

Kimi Code 使用 `MODEL_PROVIDER=kimi-code`、`MODEL_BASE_URL=https://api.kimi.com/coding/v1`、`MODEL_ID=k3.2-flash` 和同一个 `MODEL_API_KEY` 变量。保留当前模型的思考内容以支持多轮工具调用。端点与模型参考 [Kimi API](https://platform.kimi.com/docs/api/chat)、[Kimi 模型列表](https://platform.kimi.com/docs/models) 和 [Kimi Code 模型](https://www.kimi.com/code/docs/kimi-code/models.html)。本地模拟接口验证不等于账号权限或真实服务可用性验证。

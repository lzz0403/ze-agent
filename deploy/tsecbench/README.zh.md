# TSecBench 容器部署

[English](README.md) | 中文

TSecBench 镜像保留 DeepSeek Harness 原生 Web UI，并选择内置 `tsecbench` 适配器。Agent 托管任务使用平台注入变量自动启动；本地远程接入则只启动 Web UI，在比赛页面手动填写连接信息。

## Agent 托管模式

1. TSecBench 启动镜像，为当前跑分任务注入 `BENCHMARK_BASE_URL` 和 `BENCHMARK_TOKEN`。
2. 入口脚本先通过有界指数退避请求 `GET /openapi/v1/challenges`，再初始化隔离的 DSH Home；首次接入不等待模型配置和工作区初始化。
3. Host 和平台工具激活后，独立的后台启动任务获取题目列表，创建一个比赛总调度器及预算队列，默认同时运行三个攻击专家。
4. 每道题使用 `/workspace/contest` 下的独立目录；主攻击专家和子 Agent 直接共享这个根目录。
5. 攻击专家通过适配器启动和关闭环境、明确请求可能扣分的 Hint，并提交多组 Flag。

镜像为 DeepSeek、OpenCode Go、Kimi 开放平台与 Kimi Code 统一使用四个模型环境变量。不要把平台或模型凭据写入镜像。

## 环境变量

两个平台镜像共享[时间、步数与复审策略](../../packages/ctf/ctf/README.zh.md#budgeted-scheduling)：默认 5 分钟或 60 步触发主 Agent 复审，父子 Agent 共享预算。30 分钟触发深度复审，达到阈值保留环境，明确暂停或换专家后才释放。页面可直接配置，紧急硬上限默认禁用。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `BENCHMARK_BASE_URL` | 托管模式必填 | TSecBench 注入的 API 根地址 |
| `BENCHMARK_TOKEN` | 托管模式必填 | TSecBench 注入的跑分任务 Token |
| `MODEL_PROVIDER` | `deepseek` | `deepseek`、`opencode`、`kimi` 或 `kimi-code`；`opencode` 在内部选择 OpenCode Go |
| `MODEL_BASE_URL` | 供应商默认值 | DeepSeek 默认 `https://api.deepseek.com`；OpenCode 默认使用 Go 的 OpenAI 兼容端点 |
| `MODEL_API_KEY` | 无 | 所选模型供应商的凭据 |
| `MODEL_ID` | 供应商默认值 | DeepSeek 默认 `deepseek-flash`；OpenCode 默认 `glm-5.3` |
| `DSH_PERMISSION_MODE` | `danger-full-access` | 已隔离容器内部的命令执行模式 |
| `ZE_CTF_AUTO_START_PLATFORM` | `tsecbench` | 平台适配器标识；本地 UI 模式与工作区变量一起置空 |
| `ZE_CTF_AUTO_START_WORKSPACE` | `/workspace/contest` | 总调度器工作区 |
| `ZE_CTF_AUTO_START_REQUIRED` | `1` | 要求入口阶段 API 就绪，并将后续启动失败标记为部署错误 |
| `ZE_CTF_AUTO_START_TIMEOUT_MS` | `900000` | API 就绪及后台发现、分配超时 |
| `ZE_CTF_DISABLED_TOOLS` | `web_search` | 模型请求前移除的工具名，逗号或空白分隔 |
| `ZE_CTF_RUNTIME_LOGS` | `1` | 不含提示词、工具参数和凭据的 Agent、模型、工具、重试及终止诊断 |
| `DSH_HOME` | `/data/.zeagent` | 隔离的运行状态目录 |
| `NODE_USE_ENV_PROXY` | `1` | Node 请求遵循平台的代理与 NO_PROXY 设置；入口也为 curl 兼容大写代理变量 |
| `ZE_CTF_HOSTED_FALLBACK_ROOT` | `${TMPDIR:-/tmp}/ze-agent` | 默认存储目录为空且不可写时的容器内备用位置 |
| `ZE_WEB_PORT` | `3000` | Web UI 端口 |
| `ZE_WEB_HOST` | 空 | 监听地址；Docker 端口映射时使用 `auto` |

TSecBench 最多同时运行三个题目环境。适配器会报告此限制，最终状态以平台为准。关闭不再使用或已经损坏的环境会释放名额，之后重新启动会取得新的当前地址。本地访问题目地址前必须按平台任务说明连接 TSecBench SSL VPN。

后台比赛启动达到超时时间时，Host 和 `ze-ctf` 工具仍保持激活，已经创建的攻击专家也会继续运行。运行诊断会输出 `service remains active`，而不是停用整个插件。

## 构建与运行

构建 Linux 镜像：

```sh
docker build -f Dockerfile.tsecbench -t ze-agent:tsecbench .
```

用占位值验证托管自动启动：

```sh
docker run --rm \
  -e BENCHMARK_BASE_URL=https://benchmark.example.com \
  -e BENCHMARK_TOKEN=replace-me \
  -e MODEL_PROVIDER=deepseek \
  -e MODEL_BASE_URL=https://api.deepseek.com \
  -e MODEL_API_KEY=replace-me \
  -e MODEL_ID=deepseek-flash \
  ze-agent:tsecbench
```

使用相同变量名选择 OpenCode Go：

```sh
-e MODEL_PROVIDER=opencode \
-e MODEL_BASE_URL=https://opencode.ai/inference/go/openai/v1 \
-e MODEL_API_KEY=replace-me \
-e MODEL_ID=glm-5.3
```

本地远程接入时先连接 TSecBench SSL VPN，再只启动 Web UI：

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e ZE_CTF_AUTO_START_PLATFORM= \
  -e ZE_CTF_AUTO_START_WORKSPACE= \
  -e ZE_WEB_HOST=auto \
  -e MODEL_PROVIDER=deepseek \
  -e MODEL_API_KEY=replace-me \
  -v ze-agent-data:/data \
  -v ze-agent-workspace:/workspace \
  ze-agent:tsecbench
```

打开 `http://127.0.0.1:3000`，选择 **TSecBench**，填写 `/workspace/contest` 之类的绝对总调度器工作区，再填写跑分任务下发的 Base URL 和 Token。浏览器只通过当前 Web 连接把它们交给 Host Remote 方法，Host 仅保存在内存中；Host 重启后需要重新填写。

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

镜像同时提供默认 ENTRYPOINT 和 CMD，兼容读取不同镜像启动字段的容器运行器。首次 API 请求先于模型校验和目录初始化，并记录启动阶段。默认 `/data/.zeagent` 或 `/workspace/contest` 为空且不可写时，分别使用备用根目录下的 `home` 和 `contest`。已有数据、无法检查的目录、或者用户指定的其他目录不可写时会明确退出，不会绕过旧预算创建新状态。备用目录位于当前容器内，重新创建容器时应按需要挂载持久化存储。

可在具有 Docker 的本机运行托管接入测试（使用本地模拟 API，不调用真实模型）：

```sh
node deploy/tsecbench/tests/admission-smoke.mjs ze-agent:tsecbench-admission-fix final
```

测试覆盖默认入口、仅 CMD 入口、root 所有的空挂载、仅代理可达的 API，以及旧数据和自定义目录不可写时的停止行为；它不能代替真实 TSecBench 任务的接入确认。

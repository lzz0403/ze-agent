# TSecBench container deployment

English | [中文](README.zh.md)

The TSecBench carrier keeps the native DeepSeek Harness Web UI and selects the built-in `tsecbench` adapter. Hosted Agent tasks start automatically from injected variables. Local remote access starts the Web UI without auto-start and accepts connection values on the competition page.

## Hosted Agent mode

1. TSecBench starts the image and injects `BENCHMARK_BASE_URL` and `BENCHMARK_TOKEN` for the current benchmark task.
2. The entrypoint requests `GET /openapi/v1/challenges` with bounded exponential backoff before initializing the isolated DSH home; first admission does not wait for model validation or workspace setup.
3. After the Host and platform tools activate, a detached startup task discovers the challenge list and starts one coordinator with a budgeted queue, allowing three active attack experts by default.
4. Every challenge uses its own directory below `/workspace/contest`; its lead and subagents share that root directly.
5. Attack experts use the adapter for environment start and close, optional score-reducing hints, and multi-flag submission.

The image uses the same four model variables for DeepSeek, OpenCode Go, Kimi Open Platform, and Kimi Code. Do not bake platform or model credentials into the image.

## Environment

Both platform images share the [time, step, and review policy](../../packages/ctf/ctf/README.md#budgeted-scheduling): five minutes or 60 shared steps trigger coordinator review. Thirty minutes requests deep review. Thresholds retain the environment until an explicit pause or reassignment. Configure limits in the contest page; emergency hard caps default to disabled.

| Variable | Default | Purpose |
| --- | --- | --- |
| `BENCHMARK_BASE_URL` | required in hosted mode | Injected TSecBench API base URL |
| `BENCHMARK_TOKEN` | required in hosted mode | Injected benchmark task token |
| `MODEL_PROVIDER` | `deepseek` | `deepseek`, `opencode`, `kimi`, or `kimi-code`; `opencode` selects OpenCode Go internally |
| `MODEL_BASE_URL` | provider default | DeepSeek defaults to `https://api.deepseek.com`; OpenCode defaults to its OpenAI-compatible Go endpoint |
| `MODEL_API_KEY` | none | Credential for the selected model provider |
| `MODEL_ID` | provider default | DeepSeek defaults to `deepseek-flash`; OpenCode defaults to `glm-5.3` |
| `DSH_PERMISSION_MODE` | `danger-full-access` | Command execution mode inside the already isolated container |
| `ZE_CTF_AUTO_START_PLATFORM` | `tsecbench` | Platform adapter id; set empty with the workspace variable for local UI mode |
| `ZE_CTF_AUTO_START_WORKSPACE` | `/workspace/contest` | Coordinator workspace |
| `ZE_CTF_AUTO_START_REQUIRED` | `1` | Require entrypoint API readiness and mark later startup failures as deployment errors |
| `ZE_CTF_AUTO_START_TIMEOUT_MS` | `900000` | API readiness and background discovery/allocation deadline |
| `ZE_CTF_DISABLED_TOOLS` | `web_search` | Comma- or whitespace-separated model tools removed before model requests |
| `ZE_CTF_RUNTIME_LOGS` | `1` | Privacy-safe Agent, model, tool, retry, and terminal diagnostics |
| `DSH_HOME` | `/data/.zeagent` | Isolated runtime state |
| `NODE_USE_ENV_PROXY` | `1` | Node requests honor platform proxy and NO_PROXY settings; the entrypoint also supports uppercase proxy variables for curl |
| `ZE_CTF_HOSTED_FALLBACK_ROOT` | `${TMPDIR:-/tmp}/ze-agent` | Container-local fallback when default storage is empty and unwritable |
| `ZE_WEB_PORT` | `3000` | Web UI port |
| `ZE_WEB_HOST` | empty | Bind address; use `auto` for Docker port publishing |

TSecBench allows at most three active challenge environments. The adapter reports that limit and the platform remains authoritative. Closing an unused or damaged environment releases its slot; a later start receives a new current address. Local target addresses require the TSecBench SSL VPN described by the platform task.

If background contest startup reaches its deadline, the Host and `ze-ctf` tools remain active and already-created attack experts keep running. Runtime diagnostics report `service remains active` instead of deactivating the plugin.

## Build and run

Build the Linux carrier:

```sh
docker build -f Dockerfile.tsecbench -t ze-agent:tsecbench .
```

Test hosted auto-start with placeholder values:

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

Select OpenCode Go with the same variable names:

```sh
-e MODEL_PROVIDER=opencode \
-e MODEL_BASE_URL=https://opencode.ai/inference/go/openai/v1 \
-e MODEL_API_KEY=replace-me \
-e MODEL_ID=glm-5.3
```

For local remote access, connect the TSecBench SSL VPN first, then start only the Web UI:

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

Open `http://127.0.0.1:3000`, select **TSecBench**, enter an absolute coordinator workspace such as `/workspace/contest`, then enter the Base URL and Token issued for the task. The browser sends them to the Host Remote method over the current Web connection; the Host retains them in memory only. Restarting the Host requires entering them again.

Use **Budget and scheduling → Load scheduling settings → Save and apply** on the contest page to adjust each workspace’s budgets, concurrency, and circuit without restarting the container or changing environment variables. Spent budgets are retained; see [scheduling settings](../../packages/ctf/ctf/README.md#budgeted-scheduling).

Kimi Open Platform uses the same neutral variables. Choose a model ID served by your endpoint:

```sh
-e MODEL_PROVIDER=kimi \
-e MODEL_BASE_URL=https://api.moonshot.cn/v1 \
-e MODEL_API_KEY=replace-me \
-e MODEL_ID=kimi-k3.1-pro
```

If the official `https://api.kimi.com/coding/` root (or the `.ai` host) is supplied, the entrypoint and provider configuration normalize it to `/coding/v1`. This adapter uses OpenAI Chat Completions; `/coding/chat/completions` returns 404. Custom gateway addresses remain unchanged.

For Kimi Code, use `MODEL_PROVIDER=kimi-code`, `MODEL_BASE_URL=https://api.kimi.com/coding/v1`, `MODEL_ID=k3.2-flash`, and the same `MODEL_API_KEY` variable. Reasoning content is retained for multi-step tool calls. Endpoint and model references: [Kimi API](https://platform.kimi.com/docs/api/chat), [Kimi model list](https://platform.kimi.com/docs/models), and [Kimi Code models](https://www.kimi.com/code/docs/kimi-code/models.html). Local simulated endpoint tests do not verify account access or live service availability.

The image supplies both a default ENTRYPOINT and CMD for runners that read different image startup fields. Its first API request precedes model validation and directory setup, with startup stages recorded. If default `/data/.zeagent` or `/workspace/contest` is empty and unwritable, the entrypoint uses `home` or `contest` under the fallback root. Unwritable retained data, uninspectable directories, or custom paths cause an explicit failure; they never create fresh state around an old budget. Fallback storage belongs to the current container; mount persistent storage when retaining it across container replacement is required.

Run the hosted admission test locally with Docker (local simulated API; no real model calls):

```sh
node deploy/tsecbench/tests/admission-smoke.mjs ze-agent:tsecbench-admission-fix final
```

It covers the default entrypoint, CMD-only startup, root-owned empty mounts, an API reachable only through an injected proxy, and stopping on unwritable retained data or custom paths. It does not establish admission to a real TSecBench run.

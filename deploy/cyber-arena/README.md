# Cyber Arena container deployment

English | [中文](README.zh.md)

This image is the platform-specific carrier for Ze Agent's `cyber-arena`
adapter. It keeps the native DeepSeek Harness Web UI and starts competition
orchestration in the background after the Host and platform tools activate.

## Startup lifecycle

1. Cyber Arena creates the container and injects `ARENA_SOLVER_BASE_URL` and
   `BENCHMARK_TOKEN` for the current attempt.
2. The entrypoint initializes an isolated DSH home at `/data/.zeagent`.
3. The entrypoint waits for the injected sidecar endpoint with bounded
   exponential backoff, then the `cyber-arena` adapter discovers the contest
   in a detached startup task.
4. Ze Agent creates one contest coordinator and queues the questions, with
   three active attack experts by default. Children share their question's budget.
5. Each question uses its own directory below `/workspace/contest`; every
   agent working on that question shares the same directory.

Cyber Arena's protocol supplies challenge-sidecar credentials only. Model
access uses the same four variables for every supported provider. Never bake
either platform or model credentials into the image.

## Environment

Both platform images share the [time, step, and review policy](../../packages/ctf/ctf/README.md#budgeted-scheduling): five minutes or 60 shared steps trigger coordinator review. Thirty minutes requests deep review. Thresholds retain the environment until an explicit pause or reassignment. Configure limits in the contest page; emergency hard caps default to disabled.

| Variable | Default | Purpose |
| --- | --- | --- |
| `ARENA_SOLVER_BASE_URL` | required | Injected Cyber Arena sidecar URL |
| `BENCHMARK_TOKEN` | required | Injected attempt token |
| `MODEL_PROVIDER` | `deepseek` | `deepseek`, `opencode`, `kimi`, or `kimi-code`; `opencode` selects OpenCode Go internally |
| `MODEL_BASE_URL` | provider default | DeepSeek defaults to `https://api.deepseek.com`; OpenCode defaults to its OpenAI-compatible Go endpoint |
| `MODEL_API_KEY` | none | Credential for the selected model provider |
| `MODEL_ID` | provider default | DeepSeek defaults to `deepseek-flash`; OpenCode defaults to `glm-5.3` |
| `DSH_PERMISSION_MODE` | `workspace-write` | Set `danger-full-access` if the container has no usable sandbox backend |
| `ZE_CTF_AUTO_START_PLATFORM` | `cyber-arena` | Platform adapter id |
| `ZE_CTF_AUTO_START_WORKSPACE` | `/workspace/contest` | Coordinator workspace |
| `ZE_CTF_AUTO_START_REQUIRED` | `1` | Require entrypoint API readiness and mark later startup failures as deployment errors |
| `ZE_CTF_AUTO_START_TIMEOUT_MS` | `900000` | Sidecar readiness and background discovery/allocation deadline |
| `ZE_CTF_DISABLED_TOOLS` | `web_search` | Comma- or whitespace-separated model tools removed before requests are sent |
| `ZE_CTF_RUNTIME_LOGS` | `1` | Emit Agent/model/tool/retry/terminal diagnostics without prompt or argument content |
| `DSH_HOME` | `/data/.zeagent` | Isolated runtime state |
| `ZE_WEB_PORT` | `3000` | Web UI port |
| `ZE_WEB_HOST` | empty | Bind address; use `auto` for Docker port publishing |

Set both `ZE_CTF_AUTO_START_PLATFORM` and `ZE_CTF_AUTO_START_WORKSPACE` to an
empty string to start only the Web UI. Do not reuse `/workspace` between
different platform attempts unless the persisted state intentionally belongs
to the same attempt.

Cyber Arena currently forbids `web_search`, so the image removes it from both
the attack-expert preset and every Agent's inherited tool registry by default.
Override `ZE_CTF_DISABLED_TOOLS` when another competition publishes a different
tool policy. Set `ZE_CTF_RUNTIME_LOGS=0` only after diagnosing the attempt: the
default logs include model-call counters and exact terminal reasons but omit
prompts, tool arguments, tool outputs, and credentials.

The Host and `ze-ctf` tools remain active if background contest startup reaches
its deadline; the runtime logs `service remains active` instead of unloading the
plugin or stopping already-created attack experts. Cyber Arena GET requests are
retried up to three times for transient network, rate-limit, and gateway
failures. Mutating requests such as start, submit, close, and finish are never
automatically replayed.

## Local examples

Build the platform image:

```sh
docker build -f Dockerfile.cyber-arena -t ze-agent:cyber-arena .
```
Start a real attempt (placeholder values only):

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

To use OpenCode Go, keep the platform variables unchanged and replace only
the four model variables:

```sh
-e MODEL_PROVIDER=opencode \
-e MODEL_BASE_URL=https://opencode.ai/inference/go/openai/v1 \
-e MODEL_API_KEY=replace-me \
-e MODEL_ID=glm-5.3
```

Open only the Web UI at `http://127.0.0.1:3000`:

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e ZE_CTF_AUTO_START_PLATFORM= \
  -e ZE_CTF_AUTO_START_WORKSPACE= \
  -e ZE_WEB_HOST=auto \
  ze-agent:cyber-arena
```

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

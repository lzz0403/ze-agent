# Cyber Arena container deployment

English | [中文](README.zh.md)

This image is the platform-specific carrier for Ze Agent's `cyber-arena`
adapter. It keeps the native DeepSeek Harness Web UI and starts competition
orchestration as part of Host initialization.

## Startup lifecycle

1. Cyber Arena creates the container and injects `ARENA_SOLVER_BASE_URL` and
   `BENCHMARK_TOKEN` for the current attempt.
2. The entrypoint initializes an isolated DSH home at `/data/.zeagent`.
3. The entrypoint waits for the injected sidecar endpoint with bounded
   exponential backoff, then the `cyber-arena` adapter discovers the contest.
4. Ze Agent creates one contest coordinator, then one attack-expert session
   for every question. Attack experts may spawn focused subagents.
5. Each question uses its own directory below `/workspace/contest`; every
   agent working on that question shares the same directory.

Cyber Arena's protocol supplies challenge-sidecar credentials only. Autonomous
model turns also require `DEEPSEEK_API_KEY` (or a separately configured model
provider) to be injected at deployment time. Never bake either token into the
image.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `ARENA_SOLVER_BASE_URL` | required | Injected Cyber Arena sidecar URL |
| `BENCHMARK_TOKEN` | required | Injected attempt token |
| `DEEPSEEK_API_KEY` | none | DeepSeek model credential |
| `DEEPSEEK_BASE_URL` | provider default | Use `https://api.deepseek.com/anthropic` for DeepSeek's Anthropic-compatible route |
| `DSH_PERMISSION_MODE` | `workspace-write` | Set `danger-full-access` if the container has no usable sandbox backend |
| `ZE_CTF_AUTO_START_PLATFORM` | `cyber-arena` | Platform adapter id |
| `ZE_CTF_AUTO_START_WORKSPACE` | `/workspace/contest` | Coordinator workspace |
| `ZE_CTF_AUTO_START_REQUIRED` | `1` | Exit when platform startup fails |
| `ZE_CTF_AUTO_START_TIMEOUT_MS` | `120000` | Sidecar readiness and discovery/startup deadline |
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
  -e DEEPSEEK_API_KEY=replace-me \
  -e DEEPSEEK_BASE_URL=https://api.deepseek.com/anthropic \
  -e DSH_PERMISSION_MODE=danger-full-access \
  ze-agent:cyber-arena
```

Open only the Web UI at `http://127.0.0.1:3000`:

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e ZE_CTF_AUTO_START_PLATFORM= \
  -e ZE_CTF_AUTO_START_WORKSPACE= \
  -e ZE_WEB_HOST=auto \
  ze-agent:cyber-arena
```

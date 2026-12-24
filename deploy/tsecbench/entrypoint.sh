#!/bin/sh
set -eu

# Support both Docker ENTRYPOINT and runners that execute only the image CMD.
if [ "${1:-}" = "/usr/local/bin/ze-agent-entrypoint" ]; then
  shift
fi
startup_stage=environment
trap 'startup_status=$?; if [ "$startup_status" -ne 0 ]; then echo "ze-agent: startup failed stage=$startup_stage exit=$startup_status" >&2; fi' EXIT

export DSH_HOME="${DSH_HOME:-/data/.zeagent}"
export DSH_TELEMETRY_DISABLED="${DSH_TELEMETRY_DISABLED:-1}"
export NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}"
if [ "${http_proxy+x}" != x ] && [ -n "${HTTP_PROXY:-}" ]; then
  export http_proxy="$HTTP_PROXY"
fi
if [ "${https_proxy+x}" != x ] && [ -n "${HTTPS_PROXY:-}" ]; then
  export https_proxy="$HTTPS_PROXY"
fi

# Set both auto-start values to empty to use the browser's local connection form.
export ZE_CTF_AUTO_START_PLATFORM="${ZE_CTF_AUTO_START_PLATFORM-tsecbench}"
export ZE_CTF_AUTO_START_WORKSPACE="${ZE_CTF_AUTO_START_WORKSPACE-/workspace/contest}"
export ZE_CTF_AUTO_START_REQUIRED="${ZE_CTF_AUTO_START_REQUIRED-1}"
export ZE_CTF_AUTO_START_TIMEOUT_MS="${ZE_CTF_AUTO_START_TIMEOUT_MS-900000}"
export ZE_CTF_DISABLED_TOOLS="${ZE_CTF_DISABLED_TOOLS-web_search}"
export ZE_CTF_RUNTIME_LOGS="${ZE_CTF_RUNTIME_LOGS-1}"
export MODEL_PROVIDER="${MODEL_PROVIDER-deepseek}"

echo "ze-agent: startup stage=environment uid=$(id -u) platform=${ZE_CTF_AUTO_START_PLATFORM:-browser}"
if [ "$ZE_CTF_AUTO_START_PLATFORM" = "tsecbench" ] \
  && [ "$ZE_CTF_AUTO_START_REQUIRED" = "1" ]; then
  startup_stage=platform-admission
  missing=""
  [ -n "${BENCHMARK_BASE_URL:-}" ] || missing="$missing BENCHMARK_BASE_URL"
  [ -n "${BENCHMARK_TOKEN:-}" ] || missing="$missing BENCHMARK_TOKEN"
  if [ -n "$missing" ]; then
    echo "ze-agent: missing required TSecBench environment:$missing" >&2
    exit 78
  fi
  /usr/local/bin/ze-agent-wait-for-tsecbench
fi

startup_stage=model-configuration
case "$MODEL_PROVIDER" in
  deepseek)
    export MODEL_BASE_URL="${MODEL_BASE_URL-https://api.deepseek.com}"
    export MODEL_ID="${MODEL_ID-deepseek-flash}"
    ;;
  opencode)
    export MODEL_BASE_URL="${MODEL_BASE_URL-https://opencode.ai/inference/go/openai/v1}"
    export MODEL_ID="${MODEL_ID-glm-5.3}"
    ;;
  kimi)
    export MODEL_BASE_URL="${MODEL_BASE_URL-https://api.moonshot.cn/v1}"
    export MODEL_ID="${MODEL_ID-kimi-k3.1-pro}"
    ;;
  kimi-code)
    export MODEL_BASE_URL="${MODEL_BASE_URL-https://api.kimi.com/coding/v1}"
    export MODEL_ID="${MODEL_ID-k3.2-flash}"
    ;;
  *)
    echo "ze-agent: MODEL_PROVIDER must be deepseek, opencode, kimi, or kimi-code" >&2
    exit 78
    ;;
esac

echo "ze-agent: competition platform: ${ZE_CTF_AUTO_START_PLATFORM:-browser configuration}"
# The official /coding/ root speaks Anthropic; this route uses Chat Completions.
case "$MODEL_PROVIDER:$MODEL_BASE_URL" in
  kimi-code:https://api.kimi.com/coding|kimi-code:https://api.kimi.com/coding/|kimi-code:https://api.kimi.ai/coding|kimi-code:https://api.kimi.ai/coding/)
    export MODEL_BASE_URL="${MODEL_BASE_URL%/}/v1"
    echo "ze-agent: normalized Kimi Code base URL for OpenAI Chat Completions"
    ;;
esac

echo "ze-agent: disabled model tools: ${ZE_CTF_DISABLED_TOOLS:-none}"
echo "ze-agent: runtime diagnostics: ${ZE_CTF_RUNTIME_LOGS}"
echo "ze-agent: model route: $MODEL_PROVIDER/$MODEL_ID"
echo "ze-agent: model base URL: $MODEL_BASE_URL"
if [ -n "${MODEL_API_KEY:-}" ]; then
  echo "ze-agent: model credential: configured"
else
  echo "ze-agent: model credential: missing (MODEL_API_KEY is empty)"
fi

startup_stage=storage
# Use a container-local path only when the default location has no retained data.
# An existing or unreadable journal must never be bypassed to reset its budget.
prepare_storage() {
  prepared_path=$1
  storage_default=$2
  storage_fallback=$3
  if mkdir -p "$prepared_path" 2>/dev/null && [ -w "$prepared_path" ]; then
    return
  fi
  if [ "$prepared_path" != "$storage_default" ]; then
    echo "ze-agent: configured storage is not writable: $prepared_path" >&2
    exit 73
  fi
  if [ ! -e "$prepared_path" ]; then
    storage_parent=$(dirname "$prepared_path")
    while [ ! -e "$storage_parent" ] && [ "$storage_parent" != / ]; do
      storage_parent=$(dirname "$storage_parent")
    done
    if [ ! -d "$storage_parent" ] || [ ! -r "$storage_parent" ] || [ ! -x "$storage_parent" ]; then
      echo "ze-agent: cannot inspect storage parent; refusing to replace it: $storage_parent" >&2
      exit 73
    fi
  else
    if [ ! -d "$prepared_path" ] || [ ! -r "$prepared_path" ] || [ ! -x "$prepared_path" ]; then
      echo "ze-agent: cannot inspect retained storage; refusing to replace it: $prepared_path" >&2
      exit 73
    fi
    retained_entry=$(find "$prepared_path" -mindepth 1 -maxdepth 1 -print -quit)
    if [ -n "$retained_entry" ]; then
      echo "ze-agent: retained storage is not writable; refusing to reset it: $prepared_path" >&2
      exit 73
    fi
  fi
  mkdir -p "$storage_fallback"
  if [ ! -w "$storage_fallback" ]; then
    echo "ze-agent: fallback storage is not writable: $storage_fallback" >&2
    exit 73
  fi
  echo "ze-agent: empty default storage is not writable; using $storage_fallback" >&2
  prepared_path=$storage_fallback
}

fallback_root="${ZE_CTF_HOSTED_FALLBACK_ROOT:-${TMPDIR:-/tmp}/ze-agent}"
prepare_storage "$DSH_HOME" /data/.zeagent "$fallback_root/home"
export DSH_HOME="$prepared_path"
if [ -n "$ZE_CTF_AUTO_START_WORKSPACE" ]; then
  prepare_storage "$ZE_CTF_AUTO_START_WORKSPACE" /workspace/contest "$fallback_root/contest"
  export ZE_CTF_AUTO_START_WORKSPACE="$prepared_path"
fi

startup_stage=profile
profile="$DSH_HOME/profiles/ze"
if [ ! -f "$profile/package.json" ]; then
  mkdir -p "$profile"
  cp -R /opt/ze-profile/. "$profile/"
fi

port="${ZE_WEB_PORT:-3000}"
host="${ZE_WEB_HOST:-}"
if [ "$host" = "auto" ]; then
  host="$(hostname -i | awk '{ print $1 }')"
fi

startup_stage=host
echo "ze-agent: startup stage=host home=$DSH_HOME workspace=${ZE_CTF_AUTO_START_WORKSPACE:-browser}"
if [ -n "$host" ]; then
  exec node --heapsnapshot-near-heap-limit=1 --report-on-fatalerror \
    /app/node_modules/@deepseek-ai/dsh/lib/bin.js ze --no-open --host "$host" --port "$port" "$@"
fi

exec node --heapsnapshot-near-heap-limit=1 --report-on-fatalerror \
  /app/node_modules/@deepseek-ai/dsh/lib/bin.js ze --no-open --port "$port" "$@"

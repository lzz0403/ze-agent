#!/bin/sh
set -eu

export DSH_HOME="${DSH_HOME:-/data/.zeagent}"
export DSH_TELEMETRY_DISABLED="${DSH_TELEMETRY_DISABLED:-1}"

# Defaults apply only when a variable is absent. Set both auto-start variables
# to the empty string to run the UI without starting a platform contest.
export ZE_CTF_AUTO_START_PLATFORM="${ZE_CTF_AUTO_START_PLATFORM-cyber-arena}"
export ZE_CTF_AUTO_START_WORKSPACE="${ZE_CTF_AUTO_START_WORKSPACE-/workspace/contest}"
export ZE_CTF_AUTO_START_REQUIRED="${ZE_CTF_AUTO_START_REQUIRED-1}"
export ZE_CTF_AUTO_START_TIMEOUT_MS="${ZE_CTF_AUTO_START_TIMEOUT_MS-120000}"
export ZE_CTF_DISABLED_TOOLS="${ZE_CTF_DISABLED_TOOLS-web_search}"
export ZE_CTF_RUNTIME_LOGS="${ZE_CTF_RUNTIME_LOGS-1}"

echo "ze-agent: disabled model tools: ${ZE_CTF_DISABLED_TOOLS:-none}"
echo "ze-agent: runtime diagnostics: ${ZE_CTF_RUNTIME_LOGS}"

profile="$DSH_HOME/profiles/ze"
if [ ! -f "$profile/package.json" ]; then
  mkdir -p "$profile"
  cp -R /opt/ze-profile/. "$profile/"
fi

if [ "$ZE_CTF_AUTO_START_PLATFORM" = "cyber-arena" ] \
  && [ "$ZE_CTF_AUTO_START_REQUIRED" = "1" ]; then
  missing=""
  [ -n "${ARENA_SOLVER_BASE_URL:-}" ] || missing="$missing ARENA_SOLVER_BASE_URL"
  [ -n "${BENCHMARK_TOKEN:-}" ] || missing="$missing BENCHMARK_TOKEN"
  if [ -n "$missing" ]; then
    echo "ze-agent: missing required Cyber Arena environment:$missing" >&2
    exit 78
  fi
  /usr/local/bin/ze-agent-wait-for-arena
fi

port="${ZE_WEB_PORT:-3000}"
host="${ZE_WEB_HOST:-}"
if [ "$host" = "auto" ]; then
  host="$(hostname -i | awk '{ print $1 }')"
fi

if [ -n "$host" ]; then
  exec node --heapsnapshot-near-heap-limit=1 --report-on-fatalerror \
    /app/node_modules/@deepseek-ai/dsh/lib/bin.js ze --no-open --host "$host" --port "$port" "$@"
fi

exec node --heapsnapshot-near-heap-limit=1 --report-on-fatalerror \
  /app/node_modules/@deepseek-ai/dsh/lib/bin.js ze --no-open --port "$port" "$@"

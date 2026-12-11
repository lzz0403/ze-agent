#!/bin/sh
set -eu

base_url="${ARENA_SOLVER_BASE_URL:-}"
token="${BENCHMARK_TOKEN:-}"
timeout_ms="${ZE_CTF_AUTO_START_TIMEOUT_MS:-120000}"

case "$timeout_ms" in
  ''|*[!0-9]*)
    echo "ze-agent: ZE_CTF_AUTO_START_TIMEOUT_MS must be a positive integer" >&2
    exit 78
    ;;
esac

if [ "$timeout_ms" -lt 1000 ]; then
  echo "ze-agent: ZE_CTF_AUTO_START_TIMEOUT_MS must be at least 1000" >&2
  exit 78
fi

case "$base_url" in
  http://*|https://*) ;;
  *)
    echo "ze-agent: ARENA_SOLVER_BASE_URL must be an HTTP(S) URL" >&2
    exit 78
    ;;
esac

api_base="${base_url%/}"
case "$api_base" in
  */openapi/v1) ;;
  *) api_base="$api_base/openapi/v1" ;;
esac
endpoint="$api_base/challenges"
timeout_seconds=$(( (timeout_ms + 999) / 1000 ))
deadline=$(( $(date +%s) + timeout_seconds ))
attempt=1
delay=1
error_file=/tmp/ze-agent-cyber-arena-preflight.err

cleanup() {
  rm -f "$error_file"
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM

echo "ze-agent: waiting up to ${timeout_seconds}s for the Cyber Arena challenges API"

while :; do
  : > "$error_file"
  if http_code=$(curl \
    --silent \
    --show-error \
    --output /dev/null \
    --write-out '%{http_code}' \
    --noproxy '*' \
    --connect-timeout 5 \
    --max-time 15 \
    --header "BENCHMARK_TOKEN: $token" \
    --url "$endpoint" \
    2>"$error_file"); then
    curl_status=0
  else
    curl_status=$?
  fi

  case "$http_code" in
    2??)
      echo "ze-agent: Cyber Arena challenges API is ready (HTTP $http_code)"
      exit 0
      ;;
    4??)
      echo "ze-agent: Cyber Arena challenges API rejected the injected attempt (HTTP $http_code)" >&2
      exit 78
      ;;
  esac

  now=$(date +%s)
  diagnostic=$(tr '\r\n' '  ' < "$error_file" | cut -c1-300)
  if [ -z "$diagnostic" ]; then
    diagnostic="no HTTP response"
  fi
  echo "ze-agent: Cyber Arena API attempt $attempt unavailable (curl=$curl_status, HTTP=$http_code): $diagnostic" >&2

  if [ "$now" -ge "$deadline" ]; then
    echo "ze-agent: Cyber Arena challenges API did not become ready within ${timeout_seconds}s" >&2
    exit 69
  fi

  remaining=$(( deadline - now ))
  sleep_for=$delay
  if [ "$sleep_for" -gt "$remaining" ]; then
    sleep_for=$remaining
  fi
  if [ "$sleep_for" -gt 0 ]; then
    sleep "$sleep_for"
  fi
  if [ "$delay" -lt 10 ]; then
    delay=$(( delay * 2 ))
    if [ "$delay" -gt 10 ]; then
      delay=10
    fi
  fi
  attempt=$(( attempt + 1 ))
done

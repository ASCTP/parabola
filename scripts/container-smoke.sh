#!/usr/bin/env bash
# Runs every role of the container image with a read-only root file system and
# waits for each one to report healthy.
# Usage: scripts/container-smoke.sh <image>   (ENGINE=podman to use Podman)
set -euo pipefail

image="${1:?usage: container-smoke.sh <image>}"
engine="${ENGINE:-docker}"
prefix="parabola-smoke-$$"
roles=(store serve sync)

cleanup() {
  for role in "${roles[@]}"; do
    "$engine" rm --force --volumes "$prefix-$role" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT

fail() {
  echo "FAIL: $1" >&2
  "$engine" logs "$prefix-$2" >&2 || true
  exit 1
}

"$engine" run --rm --read-only "$image" help >/dev/null
"$engine" run --rm --read-only "$image" list >/dev/null
user="$("$engine" run --rm --entrypoint id "$image" -u)"
[ "$user" != "0" ] || { echo "FAIL: the image runs as root" >&2; exit 1; }

start() {
  local role="$1"
  shift
  "$engine" run --detach --name "$prefix-$role" --read-only \
    --cap-drop ALL --security-opt no-new-privileges \
    "$image" "$role" "$@" >/dev/null
}

start store --host 0.0.0.0 --token smoke-token-0123456789abcdef0123456789
start serve --host 0.0.0.0 --token smoke-token-0123456789abcdef0123456789
# The worker keeps running when a task fails, so this needs no live chain.
start sync --watch --network testnet --stellar-start-ledger 1

for role in "${roles[@]}"; do
  status=starting
  for _ in $(seq 60); do
    status="$("$engine" inspect --format '{{.State.Health.Status}}' "$prefix-$role")"
    [ "$status" = healthy ] && break
    sleep 1
  done
  [ "$status" = healthy ] || fail "$role is $status" "$role"
  [ "$("$engine" inspect --format '{{.State.Running}}' "$prefix-$role")" = true ] ||
    fail "$role stopped" "$role"
  echo "ok: $role is healthy"
done

# Stopping must be clean: the CLI handles SIGTERM itself.
for role in "${roles[@]}"; do
  "$engine" stop --time 20 "$prefix-$role" >/dev/null
  code="$("$engine" inspect --format '{{.State.ExitCode}}' "$prefix-$role")"
  [ "$code" = 0 ] || fail "$role exited with $code on stop" "$role"
  echo "ok: $role stopped cleanly"
done

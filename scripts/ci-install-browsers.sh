#!/usr/bin/env bash
# Installs the given Playwright browsers and their system packages on a CI runner. A step that hangs is stopped after
# 5 minutes and tried again, up to 3 times. Usage: ci-install-browsers.sh chromium [firefox webkit]
set -uo pipefail
LIMIT=${INSTALL_LIMIT:-5m}

attempt() {
  local label=$1 try
  shift
  for try in 1 2 3; do
    "$@" && return 0
    echo "::warning::$label: attempt $try failed or took longer than $LIMIT"
    sleep "${INSTALL_PAUSE:-5}"
  done
  echo "::error::$label: gave up after 3 attempts"
  return 1
}

# apt runs as root, so `timeout` must too, or it could not stop it. The download needs no root.
attempt "system packages" sudo env "PATH=$PATH" timeout -k 15 "$LIMIT" pnpm exec playwright install-deps "$@" &&
  attempt "browsers" timeout -k 15 "$LIMIT" pnpm exec playwright install "$@"

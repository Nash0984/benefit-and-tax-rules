#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

: "${WORKERS_CI:?This preview command must run inside Cloudflare Workers Builds}"
: "${WORKERS_CI_BRANCH:?Workers Builds did not provide WORKERS_CI_BRANCH}"

if [[ "$WORKERS_CI_BRANCH" == "main" ]]; then
  echo "The preview command must never run for the production branch." >&2
  exit 1
fi

# Pull requests run the complete test suite in the Build command. Do not deploy
# unmerged code or give preview Workers access to production runtime bindings.
echo "Checks passed. Worker previews are intentionally not deployed."

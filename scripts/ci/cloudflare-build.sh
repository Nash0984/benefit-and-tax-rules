#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

if [[ "${CI:-}" == "true" && "${WORKERS_CI:-}" != "1" ]]; then
  echo "This CI entry point is configured for Cloudflare Workers Builds." >&2
  exit 1
fi

if [[ "${WORKERS_CI:-}" == "1" ]]; then
  : "${WORKERS_CI_COMMIT_SHA:?Workers Builds did not provide WORKERS_CI_COMMIT_SHA}"
  : "${WORKERS_CI_BRANCH:?Workers Builds did not provide WORKERS_CI_BRANCH}"

  if [[ ! "$WORKERS_CI_COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]]; then
    echo "WORKERS_CI_COMMIT_SHA must be a full lowercase Git commit SHA." >&2
    exit 1
  fi

  checked_out_commit="$(git rev-parse --verify HEAD)"
  if [[ "$checked_out_commit" != "$WORKERS_CI_COMMIT_SHA" ]]; then
    echo "Workers Builds commit does not match the checked-out commit." >&2
    exit 1
  fi
fi

temporary_directory="$(mktemp -d "${TMPDIR:-/tmp}/rules-ci.XXXXXX")"
trap 'rm -rf "$temporary_directory"' EXIT

python3 -m venv "$temporary_directory/python"
export PATH="$temporary_directory/python/bin:$PATH"
PIP_CONFIG_FILE=/dev/null python3 -m pip install --disable-pip-version-check --only-binary :all: -r requirements.txt

npm ci --ignore-scripts --no-audit --no-fund
npm run check-rules
# The database tests run on GitHub, against a PostgreSQL service inside the job, so no build uses the Neon project for tests.
npm run test:unit

npx --no-install wrangler deploy \
  --dry-run \
  --outdir "$temporary_directory/http-api-worker" \
  --config http-api-worker/wrangler.jsonc

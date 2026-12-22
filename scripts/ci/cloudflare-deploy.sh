#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

: "${WORKERS_CI:?This release command must run inside Cloudflare Workers Builds}"
: "${WORKERS_CI_BRANCH:?Workers Builds did not provide WORKERS_CI_BRANCH}"
: "${WORKERS_CI_COMMIT_SHA:?Workers Builds did not provide WORKERS_CI_COMMIT_SHA}"
: "${RULES_PUBLISHING_DATABASE_URL:?Set the production Neon publisher connection string as a secret}"
: "${RULES_API_ORIGIN:?Set the public Rules API origin as a build variable}"

if [[ "$WORKERS_CI" != "1" ]]; then
  echo "Refusing to publish outside Cloudflare Workers Builds." >&2
  exit 1
fi

if [[ "$WORKERS_CI_BRANCH" != "main" ]]; then
  echo "Refusing to publish or deploy a non-production branch." >&2
  exit 1
fi

if [[ ! "$WORKERS_CI_COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "WORKERS_CI_COMMIT_SHA must be a full lowercase Git commit SHA." >&2
  exit 1
fi

checked_out_commit="$(git rev-parse --verify HEAD)"
if [[ "$checked_out_commit" != "$WORKERS_CI_COMMIT_SHA" ]]; then
  echo "Workers Builds commit does not match the checked-out commit." >&2
  exit 1
fi

api_origin="$(node --input-type=module -e '
  const value = process.env.RULES_API_ORIGIN;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("RULES_API_ORIGIN must be an HTTPS origin without credentials, path, query, or fragment.");
  }
  process.stdout.write(url.origin);
')"

if [[ -n "${SITE_DEPLOY_HOOK_URL:-}" ]]; then
  node --input-type=module -e '
    const url = new URL(process.env.SITE_DEPLOY_HOOK_URL);
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new Error("SITE_DEPLOY_HOOK_URL must use HTTPS and must not contain URL credentials.");
    }
  '
fi

temporary_directory="$(mktemp -d "${TMPDIR:-/tmp}/rules-release.XXXXXX")"
trap 'rm -rf "$temporary_directory"' EXIT

export EXPECTED_COMMIT="$WORKERS_CI_COMMIT_SHA"
manifest_file="$temporary_directory/release-manifest.txt"
remote_manifest_file="$temporary_directory/remote-manifest.txt"
dashboard_file="$temporary_directory/dashboard.html"
index_file="$temporary_directory/index.json"

node rule-publishing/publish-release-to-neon.js \
  --commit "$WORKERS_CI_COMMIT_SHA" \
  --channel staging \
  --manifest-out "$manifest_file"

npx --no-install wrangler deploy --config http-api-worker/wrangler.jsonc

curl --fail --silent --show-error --retry 10 --retry-all-errors --retry-delay 6 \
  "$api_origin/" --output "$dashboard_file"
grep -Fq '<title>Rules Jawn — public rule catalog</title>' "$dashboard_file"
curl --fail --silent --show-error --retry 10 --retry-all-errors --retry-delay 6 \
  "$api_origin/rule-browser.js" --output /dev/null
curl --fail --silent --show-error --retry 10 --retry-all-errors --retry-delay 6 \
  "$api_origin/rule-browser.css" --output /dev/null

verified_index=false
for attempt in {1..10}; do
  if curl --fail --silent --show-error --max-time 20 \
    "$api_origin/v1/channels/staging" --output "$index_file" 2>/dev/null; then
    if node --input-type=module - "$index_file" <<'NODE'
import { readFileSync } from 'node:fs';

const channel = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (channel.commit !== process.env.EXPECTED_COMMIT || channel.channel !== 'staging') {
  process.exit(1);
}
NODE
    then
      verified_index=true
      break
    fi
  fi
  sleep 6
done

if [[ "$verified_index" != "true" ]]; then
  echo "The staging channel did not serve the expected commit after deployment." >&2
  exit 1
fi

curl --fail --silent --show-error --retry 5 --retry-all-errors --retry-delay 3 \
  "$api_origin/v1/releases/$WORKERS_CI_COMMIT_SHA/manifest" --output "$remote_manifest_file"
if ! cmp --silent "$manifest_file" "$remote_manifest_file"; then
  echo "The live release manifest does not match the manifest published by this build." >&2
  exit 1
fi

manifest_hash="$(sha256sum "$manifest_file" | cut -d' ' -f1)"
production_channel_file="$temporary_directory/production-channel.json"
production_index_file="$temporary_directory/production-index.json"
curl --fail --silent --show-error --retry 5 --retry-all-errors --retry-delay 3 \
  "$api_origin/v1/channels/production" --output "$production_channel_file"
curl --fail --silent --show-error --retry 5 --retry-all-errors --retry-delay 3 \
  "$api_origin/v1" --output "$production_index_file"
node --input-type=module - "$production_channel_file" "$production_index_file" <<'NODE'
import { readFileSync } from 'node:fs';

const channel = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const index = JSON.parse(readFileSync(process.argv[3], 'utf8'));
if (channel.channel !== 'production' || index.commit !== channel.commit) {
  throw new Error('The default API route does not match the production channel.');
}
NODE

echo "Published and verified staging commit $WORKERS_CI_COMMIT_SHA and its Neon manifest ($manifest_hash); production remains selected by its own pointer."

if [[ -n "${SITE_DEPLOY_HOOK_URL:-}" ]]; then
  if ! curl --fail --silent --show-error --max-time 30 \
    --request POST "$SITE_DEPLOY_HOOK_URL" --output /dev/null 2>"$temporary_directory/site-hook-error.log"; then
    echo "The optional portfolio site rebuild hook failed after the API release was verified." >&2
    exit 1
  fi
  echo "Requested the optional portfolio site rebuild."
else
  echo "SITE_DEPLOY_HOOK_URL is not configured; the optional portfolio rebuild was skipped."
fi

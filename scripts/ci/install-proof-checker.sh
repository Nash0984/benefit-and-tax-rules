#!/usr/bin/env bash
# Builds the independent proof checker the explanation gate needs: Ethos, plus the CPC signatures that match cvc5.
# The cvc5 Python package comes from requirements.lock. Ethos and the signatures are fetched by commit, so the
# commit hash is the integrity check. Both pins must move together with cvc5 in requirements.txt.
#
# Usage: scripts/ci/install-proof-checker.sh DIRECTORY
# Needs: git, cmake, a C++ compiler and the GMP headers (libgmp-dev).
# Sets ETHOS_BIN and CPC_SIGNATURE_DIR in $GITHUB_ENV when that file exists.
set -euo pipefail

# cvc5 1.5.0 (tag cvc5-1.5.0). Its contrib/get-ethos-checker names the Ethos commit below.
CVC5_COMMIT="2a078f06930b52bdfaa46e31d8443504b2a98c63"
ETHOS_COMMIT="74756fb0c4a8be42e0867c4fb718c012172d5507"

DEST="${1:?Usage: install-proof-checker.sh DIRECTORY}"
mkdir -p "$DEST"
DEST="$(cd "$DEST" && pwd)"

fetch_commit() { # repository commit directory [sparse path]
  local repo="$1" commit="$2" dir="$3" sparse="${4:-}"
  rm -rf "$dir"
  mkdir -p "$dir"
  git -C "$dir" init -q
  git -C "$dir" remote add origin "$repo"
  if [[ -n "$sparse" ]]; then
    git -C "$dir" sparse-checkout set "$sparse"
  fi
  GIT_LFS_SKIP_SMUDGE=1 git -C "$dir" fetch -q --depth 1 origin "$commit"
  git -C "$dir" checkout -q FETCH_HEAD
  [[ "$(git -C "$dir" rev-parse HEAD)" == "$commit" ]]
  return 0
}

fetch_commit https://github.com/cvc5/cvc5 "$CVC5_COMMIT" "$DEST/cvc5" proofs/eo/cpc
fetch_commit https://github.com/cvc5/ethos "$ETHOS_COMMIT" "$DEST/ethos"

cmake -S "$DEST/ethos" -B "$DEST/ethos/build" -DCMAKE_BUILD_TYPE=Release > /dev/null
cmake --build "$DEST/ethos/build" --parallel "$(nproc)" > /dev/null

ETHOS_BIN="$DEST/ethos/build/src/ethos"
CPC_SIGNATURE_DIR="$DEST/cvc5/proofs/eo/cpc"
[[ -x "$ETHOS_BIN" ]]
[[ -f "$CPC_SIGNATURE_DIR/Cpc.eo" ]]

echo "ETHOS_BIN=$ETHOS_BIN"
echo "CPC_SIGNATURE_DIR=$CPC_SIGNATURE_DIR"
if [[ -n "${GITHUB_ENV:-}" ]]; then
  {
    echo "ETHOS_BIN=$ETHOS_BIN"
    echo "CPC_SIGNATURE_DIR=$CPC_SIGNATURE_DIR"
  } >> "$GITHUB_ENV"
fi

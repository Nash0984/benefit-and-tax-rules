#!/usr/bin/env bash
set -euo pipefail

# Unified local verification script for Nash0984/benefit-and-tax-rules (rules-jawn).
# Usage: ./scripts/verify.sh [--all]

ALL=0
for arg in "$@"; do
  case "$arg" in
    --all) ALL=1 ;;
    -h|--help) echo "Usage: ./scripts/verify.sh [--all]"; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
npm run check-rules
if [[ "$ALL" -eq 1 ]]; then
  npm run test:all
else
  npm run test:unit
fi
echo "==> benefit-and-tax-rules verification passed."

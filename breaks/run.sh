#!/bin/bash
# Applies one break at a time and says whether its test fails.
n=0; missed=0
git config user.email x@example.invalid; git config user.name x
for p in breaks/*.patch; do
  n=$((n+1)); [ $((n % 2)) = "$SHARD" ] || continue
  name=$(basename "$p" .patch); files=$(cat "breaks/$name.txt")
  git apply "$p" || { echo "RESULT $name NO-APPLY"; continue; }
  if [ "$files" = check-rules ]; then timeout 400 npm run -s check-rules > /tmp/out 2>&1; code=$?
  else timeout 400 node --test --test-reporter=tap $files > /tmp/out 2>&1; code=$?; fi
  if [ $code = 0 ]; then echo "RESULT $name SURVIVED"; missed=1
  else echo "RESULT $name CAUGHT ($code) $(grep -E '^not ok|FAIL|fail' /tmp/out | head -2 | cut -c1-140 | tr '\n' '|')"; fi
  git checkout -q -- . ':!breaks'; git clean -fdq -e node_modules -e breaks
done
exit $missed

# Contributing

Pull requests are the way to report a problem or propose a change. Issues are turned off.

## Setup

Node 22 and Python 3 are required.

```sh
npm ci
python3 -m pip install -r requirements.txt
```

## How to change a rule

1. Add a new entry to the rule's `versions`, with a new `effective.from`, and set the previous version's `effective.to` to the day before. Earlier versions stay, so past dates keep the rule in force then.
2. Give the version its `legal_basis` (citation and role, with a source link and locator when available; quotes are optional, and a supplied `quote_sha256` must match the quote) and its `change` (who, when, why).
3. Run `python3 -m pip install -r requirements.txt` once, then `npm run check-rules`. It runs seven checks in order, locally, without publishing or deploying anything, and all of them must pass:
   - `rule-checks/validate-rule-files.py`: each file against the schema, plus paths, ids, quote hashes and dates.
   - `rule-checks/check-worked-examples.py` and `rule-checks/check-worked-examples.mjs`: every worked example through a Python copy of the engine and through the engine apps copy, so the two must agree.
   - `catalogs/generate-catalogs.py --check`: the catalogs match the rule files. Without `--check` the command writes them.
   - `catalogs/generate-decision-assessments.py --check`: every program and jurisdiction has an explicit decision assessment. `npm run decisions:refresh` rewrites them.
   - `rule-checks/check-rule-coverage.js`: the number of active versions with no worked example or no source link, of quotes with no hash, and of yes/no rules whose examples all expect one answer may only fall. A new version therefore needs an example dated inside its period, a link, and a hash for each quote. When a number fell, save it with `--write`; `--list <name>` shows what a number is made of.
   - `rule-checks/check-quotes-and-solver.py rules --jurisdiction-hierarchy catalogs/jurisdiction-hierarchy.json`: quotes, references, gaps, federal limits, jurisdiction ancestry, and the Z3 proofs.

   GitHub Actions (`.github/workflows/checks.yml`) runs the same checks, the unit and database tests and the browser tests on every pull request and on every push to `main`. "Rule checks and unit tests" is green only when all of them ran and passed. Cloudflare Workers Builds runs the rule checks and unit tests again before a release.
4. Run `npm run readme-counts -- --write` if the rule or version counts changed. The two README sentences that quote the counts sit between `<!-- counts:... -->` markers and are written from the rule files and catalogs; the unit tests fail when they drift.
5. Open a pull request. Graham reviews and merges every change.

## Changing code

Add or update a test with each change. `npm run test:unit` needs no database or browser. `npm run test:db` needs PostgreSQL, and `npm run test:browser` needs Chromium.

## Imported rules

The qc_platform converter is for records that have not yet been brought into `rules/`; it is not the normal way to correct an existing rule. It refuses an existing output file unless `--merge-existing` is explicitly supplied. That mode adds only new, non-overlapping effective periods, treats a repeated import as unchanged, and rejects different content for an already-used effective date. Correct an imported rule in its native rule file, with its citation and worked examples, then run the rule checks.

## Licenses

Code is Apache-2.0 (`LICENSE`). Rule records under `rules/` are CC0 1.0 (`LICENSE-CC0`).

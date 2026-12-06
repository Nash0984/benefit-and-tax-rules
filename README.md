# Benefit and tax rules

This repository holds the benefit and tax rules every app reads, in one record format, with each value dated and tied to its legal source. It holds rule data only, not app code. An app copies a tagged release of these files. A rule is fixed here once, and every app picks the fix up at its next release.

## How an app uses these rules

1. Copy the files from a tagged release into the app, and record the tag.
2. Load the app's database tables (for example a Neon `rule_records` table) from that same tag.
3. Never edit a copied file. Change the rule here, then copy the next release.

## How to change a rule

1. Add a new version of the rule: same `id` and `jurisdiction`, a new `effective.from`, and the old version's `effective.to` set to the day before. The old version stays, so past dates keep the figure in force then.
2. Give the new version its source: `citation`, `url`, the quoted passage in `snippet`, its SHA-256 in `snippetHash`, and `tier` 0 once the quote was read on the primary source.
3. Run `python3 scripts/check-rules.py`. It must print "All checks pass."
4. Open a pull request. Graham reviews and merges every change.

## The record format

Every record follows qc_platform's rule record format (`server/rules/types.ts` in `Nash0984/qc_platform`):

| Field | What it holds |
|---|---|
| `id` | The rule's name, the same across all its versions |
| `jurisdiction` | Where it applies: `US`, a State code such as `PA`, or a county or city code |
| `program` | The program, such as SNAP, TANF, Medicaid or EITC |
| `kind` | `parameter` (a figure), `test` (a yes or no check), `computation`, `validation`, `deadline`, `gate`, `transition` or `permission` |
| `unit` | `cents`, `percent`, `count`, `days`, `months`, `bool`, `code`, `text`, `date` or `json` |
| `value` or `expr` | The figure, or the logic as an expression tree the engine evaluates |
| `effective` | `from` and, once a newer version exists, `to` |
| `source` | `citation`, `url`, `snippet` (the quote), `snippetHash`, `tier` (0 read on the primary source, 1 from a secondary source quoting it, 2 seeded and not checked, 3 citation only) |
| `origin` | The file, tab and row the record came from |

This follows the published practice of rules as code projects: OpenFisca keeps each parameter as values by start date with a legal reference, and PolicyEngine keeps a dated value history with a source link for each parameter.

## What is in it

`python3 scripts/check-rules.py` on 2026-12-06: 7,188 records, 6,548 rules (one rule can have several dated versions), 5,023 with a quote and 5,907 with a source link.

| Folder | Records | Where they came from |
|---|---|---|
| `rules/qc-platform/` | 1,105 | `Nash0984/qc_platform` `settings/rules/`, commit `e2b2e7e7` (2026-12-06), copied unchanged. SNAP federal and State rules, SNAP quality control, the federal EITC, education credits, and Medicaid and CHIP renewal. |
| `rules/rules-workbook/` | 6,083 | `Nash0984/graham-oneill-website` `artifacts/personal-portfolio/src/tools/rules-engine/loaded-rules/`, commit `896bff6` (2026-12-06), copied unchanged. Graham's rules workbook, quote-attested parameter register and rule sheets, with the official yearly figures for 155 federal EITC, poverty guideline, SSI and SNAP rules approved 2026-12-06. About 40 programs across 59 jurisdictions. |

## Still to come

1. The policy app's quote-checked parameters (`Nash0984/tax-benefits-policy-system`, `migrations/002_seed_programs.sql`, 516 values in 40 jurisdictions).
2. jawn_the_younger's own SNAP FY2026 and FY2027 tables, work rules under P.L. 119-21, and Medicaid community engagement rules.
3. Rules in jawnarch and JAWNmono1 that are not yet here.
4. Merging duplicates, such as the 150 topics both folders cover, into one rule each.
5. A tagged first release, then each app switching to read it.

The review behind this repository is in the grahamoneill-com-website project files, `rules-coverage/rules-base-review/`.

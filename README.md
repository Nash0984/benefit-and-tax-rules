# Benefit and tax rules

This repository holds the benefit and tax rules every app reads, one file per rule, each with its dated history and the exact words of law behind every version. It holds rule data only, not app code. An app copies a tagged release of these files. A rule is fixed here once, and every app picks the fix up at its next release.

Every rule is neurosymbolic: a plain-language form that people and AI read, and a formal form that the Z3 solver checks. Only the formal form decides an outcome. `docs/rule-format.md` describes the format in full.

## Where rules live

`rules/<jurisdiction>/<program>/<rule>.json`. Federal rules sit under `rules/US/`, and each jurisdiction's own rules under its code, such as `rules/PA/` or a county or city code such as `rules/PHL/`.

## How an app uses these rules

1. Copy the files from a tagged release into the app, and record the tag.
2. Load the app's database tables from that same tag.
3. An agency's own changes are saved as its own versions in its deployment (see "Editing in an app" in `docs/rule-format.md`).

## How to change a rule

1. Add a new entry to the rule's `versions`, with a new `effective.from`, and set the previous version's `effective.to` to the day before. Earlier versions stay, so past dates keep the rule in force then.
2. Give the version its `legal_basis` (citation, link, exact quote and its SHA-256), its `evidence` and its `change` (who, when, why).
3. Run `python3 -m pip install -r requirements.txt` once, then `python3 scripts/check-rules.py`. It must print "All checks pass."
4. Open a pull request. Graham reviews and merges every change.

## What is in it

`python3 scripts/check-rules.py` on 2026-12-06: 6,564 rules with 7,188 dated versions, across 102 programs and 61 jurisdictions; 5,023 versions quote their source.

| Came from | Rules | Versions |
|---|---|---|
| `Nash0984/qc_platform` `settings/rules/`, commit `e2b2e7e7` (2026-12-06) | 1,006 | 1,105 |
| `Nash0984/graham-oneill-website` loaded rules, commit `896bff6` (2026-12-06): Graham's rules workbook, quote-attested parameter register and rule sheets | 5,558 | 6,083 |

`scripts/convert-rule-records.py` converted them. Each rule keeps its former id in `former_ids` and every place it came from in `origin`. Each rule's `statement` starts as its source's description or title, until a person writes it in plain words.

## Still to come

1. The other original sources listed in the inventory: jawnarch, JAWNmono1, jawn_the_younger's own files, the policy app's quoted parameters, the State access options data, the retired Helium capture, partner change reporting and the remaining qc_platform research files.
2. Merging rules that two sources both hold.
3. The SMT-LIB compiler and the Z3 checks.
4. `programs.json`, `jurisdictions.json` and `facts.json`.
5. A tagged first release.

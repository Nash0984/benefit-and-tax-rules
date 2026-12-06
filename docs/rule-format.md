# Rule format, version 1 (draft for Graham's review, 2026-12-06)

Every benefit and tax rule is one JSON file that holds the rule's whole dated history, the exact words of law behind each version, its logic as a formula a solver can check, and worked examples that prove it. The symbolic rules are the only thing that decides an outcome. AI may draft a rule or read a document, but nothing it drafts takes effect until the Z3 solver checks it, its quote matches the law's text, and a named person approves it.

Each part of the format follows a published pattern, named in the last section, so the design can be pointed to.

## 1. One file per rule, with its whole history

A rule lives under the jurisdiction that issues it, then its program: `rules/<jurisdiction>/<program>/<rule-name>.json`. Federal rules sit under `rules/US/`, such as `rules/US/snap/gross-income-limit-household-of-1.json`, and each jurisdiction's own rules sit under its code, such as `rules/KY/tanf/`. One file per rule keeps every change small and easy to review, the way OpenFisca keeps one file per parameter. Section 10 compares this layout with PolicyEngine's and Code for America's.

| Field | What it holds |
|---|---|
| `format` | Always `"rule-record/1"`, so a reader knows which version of this spec the file follows |
| `id` | The rule's permanent name, such as `snap.gross-income-limit.household-of-1`. An id is never reused for another purpose |
| `title`, `description` | Plain-language name and one or two sentences on what the rule does |
| `program` | A code from `programs.json`, named with the words the regulations use |
| `agency` | The agency that administers the program or issues the rule, such as USDA Food and Nutrition Service or the IRS |
| `jurisdiction` | A code from `jurisdictions.json`: `US`, a State or territory, a tribal nation, a county or a city. Each jurisdiction names its parents, so a city rule can sit under a county and a State |
| `kind` | `parameter` (a figure), `test` (a yes or no check), `computation` (a calculated amount), `deadline`, `gate`, `transition`, `permission` or `validation` |
| `unit` | `cents`, `percent`, `count`, `days`, `months`, `bool`, `code`, `text`, `date` or `json` |
| `period` | What one value covers: `month`, `year`, `day` or `none`. A monthly income limit and a yearly credit say so |
| `inputs` | The facts the logic reads, each named in `facts.json` with its unit |
| `authority` | Only when this jurisdiction's rule replaces a rule above it: the kind of authority (State option, waiver, demonstration, jurisdiction-only or federal approval) and the id it replaces |
| `versions` | The dated history (section 2) |
| `tests` | Worked examples (section 4) |
| `origin` | Every place this rule was found before it moved here: repository, commit, file and row |

## 2. Each version carries its own law

A rule changes over time. Each change is a new entry in `versions`, and old entries stay, so a case on a past date gets the rule in force then.

| Field | What it holds |
|---|---|
| `effective.from`, `effective.to` | The days the version applies. Versions of one rule never overlap. The newest has no `to` until a newer one is added |
| `status` | `draft`, `active` or `retired`. Only `active` versions decide outcomes |
| `value` or `logic` | The figure, or the formula (section 3) |
| `legal_basis` | One entry per document that sets, implements, changes, explains or makes an exception to it: `citation`, `url`, `locator` (the exact paragraph, such as "7 CFR 273.9(a)(1)"), `quote` (the exact words), `quote_sha256`, and `role` |
| `evidence` | `tier` 0 to 3 (0: the quote was read on the primary source; 1: read in a secondary source that quotes it; 2: entered and not yet checked; 3: citation only), `verified_by`, `verified_at` |
| `change` | Who made the change, when, and why. If AI drafted it: `ai_drafted` with the model and a hash of the instructions it was given |

A version at tier 0 must quote its source, and the quote must match its hash.

## 3. Logic a solver can check

A rule's logic is an expression tree in JSON: facts, numbers, comparisons (`lt`, `le`, `eq`), arithmetic, `and`, `or`, `not`, percentages with stated rounding, and table lookups. This is the format qc_platform's engine already runs.

Law often states a general rule, then exceptions. The logic says so directly: `cases`, each with a `priority`, a `when`, a `then` and its own `legal_basis`, then a `default`. The highest-priority case whose `when` holds decides. That keeps each exception tied to the paragraph of law that creates it, the way Catala and LegalRuleML handle exceptions.

Every formula compiles to SMT-LIB, the standard input language for solvers such as Z3. Before any release, the solver proves:

1. Every rule can be met. No rule contradicts itself.
2. No two cases of the same priority give different answers for the same facts.
3. A jurisdiction's rule replaces a rule above it only when it names an authority.
4. The versions of each rule cover their dates with no overlap.

## 4. Worked examples inside each rule

Each rule carries `tests`: a name, a date, the facts, and the expected result, such as "household of 1 with $1,729 gross income on 2026-10-01 passes; $1,730 fails". The engine runs every example on every change. This is how OpenFisca tests its rules.

## 5. Where AI fits

1. **AI drafts and reads.** It may draft a new version from the law's text, or pull facts from a case document.
2. **AI never decides.** An outcome comes only from active symbolic rules.
3. **Nothing AI drafts takes effect on its own.** A drafted version stays `draft` until the solver checks pass, its quote matches the source text by hash, its examples pass, and a named person approves it.
4. **Every outcome explains itself.** A decision lists each rule, version and quote it used, so a reviewer or a hearing officer can trace it to the law.

## 6. Releases

Every merged change is checked by `scripts/check-rules.py`. Releases are tagged with Semantic Versioning: a major release when a field changes meaning, a minor release when rules are added or changed, and a patch release for a fixed typo or broken link. Each app copies one tagged release and loads its database from that same tag.

## 7. Shared lists

| File | What it holds |
|---|---|
| `programs.json` | Every program code, its name as the regulations use it, and its governing law |
| `jurisdictions.json` | Every jurisdiction and its parents, starting from qc_platform's list |
| `facts.json` | Every fact a rule can read, with its unit and plain-language meaning |
| `schema/rule-record.schema.json` | This format as a JSON Schema, so any tool can check a file |

## 8. How each existing source maps into this format

| Source | What changes |
|---|---|
| qc_platform rule files and the website's loaded rules | Same logic. Records with one id become one file, and each old record becomes a version. `source` becomes `legal_basis` and `evidence` |
| OpenFisca-style dated values (jawnarch `lib/policy-parameters`) | Each dated value becomes a version |
| Z3 axioms in TypeScript (jawnarch, JAWNmono1, jawn_the_younger, the policy app's corpus) | The assertion becomes a logic tree. Where it cannot be translated exactly, it stays `draft` with its original text kept for review |
| SQL seeds, constants and tables (policy app, jawnarch, apsllccode, partner change reporting) | Each value becomes a parameter rule, with its quote where the source has one |
| Retired database captures (Helium) | Each row becomes a version marked with its capture as origin |

Duplicates merge into one rule. Where two sources disagree on a value, both stay as versions until the primary source settles it.

## 9. Editing in an app

The rules are white label: every agency that deploys an app starts from the same shared release, with the federal rules and every jurisdiction's rules.

1. **Who can change what.** The owner keeps full configuration of everything in every deployment. Each agency also has full configuration of everything in its own deployment, federal rules included. Agency administrators decide which of their staff can edit which rules.
2. **An agency's change stays its own.** When an agency changes any rule, the change is saved as a new version in that agency's deployment, with who, when and why. It never changes the shared release or another agency's rules.
3. **Changes to rules from above are shown, never blocked.** If an agency changes a federal rule, or a rule set above its jurisdiction, the checks mark that version as different from the shared release and show the law the shared version cites. The agency decides; the record shows the difference.
4. **Every edit is a form.** Staff fill in the figure, the dates, the quote, the citation and the link. Logic is edited as a table of conditions and results, which the app turns into the logic tree. No one writes code.
5. **The same checks run before approval.** The schema check, the solver checks, the quote hash and the worked examples run on every draft. A failed check is explained in plain words. A second person approves before the version takes effect.
6. **Approved changes can come back to the shared release.** The owner can send any agency's approved change to this repository as a pull request, so every other agency can take it in its next release.
7. **New releases are the agency's choice.** When a new shared release comes out, the app shows which of the agency's own versions differ from it, and the agency decides when to take it.
8. **Branding stays out of the rules.** Each agency's name, colors and logo live in the app's settings, never in a rule file.

In the database each part is a table: rules, rule versions, legal sources, worked examples, and the change log with who approved each change.

## 10. How this compares with PolicyEngine and Code for America

Both national civic tech organizations put a shared federal layer first and each jurisdiction's own rules on top. This format follows that pattern closely enough to point to, while keeping its own design where Graham's systems need more.

| | PolicyEngine (`policyengine-us`) | Code for America (`vita-min`) | This format |
|---|---|---|---|
| Layout | Federal rules under the agency that sets them, such as `gov.usda.snap`; State rules under `gov.states.<code>`, such as `gov.states.ky.tax.income.rate` | One codebase runs GetYourRefund for federal returns and State File for State returns, with each State's own pieces kept apart (Arizona and New York today) | Federal rules under `rules/US/<program>/`, each jurisdiction's rules under `rules/<code>/<program>/`, with the administering agency named in every rule |
| Dated values | A value history by date, with metadata and a source link | Each tax year's State forms and schemas kept by State | Every rule is a dated history; each version carries its own law |
| Sources | Reference links on parameters | Official State schemas and forms | Citation, link, exact quote and its hash on every version |
| Tests | Test cases run on every change | Automated tests in the codebase | Worked examples inside each rule, run on every change |

Where this format goes further, on purpose:
1. **Quotes and hashes:** each version quotes the law and stores a hash, so a changed source is caught.
2. **Solver checks:** the logic is checked by Z3 for contradictions and overlaps, which neither project does.
3. **White label editing:** each agency edits its own deployment, and every change is recorded and shown when it differs from the shared rules.
4. **JSON in place of YAML:** the files are JSON, so the same file loads into a database table and checks against a JSON Schema.

Following the same pattern as these partners is something we can point to. It is not a certification, and the format does not copy either project's files or code.

## 11. The published patterns this follows

| Part of the format | Pattern | Where it is published |
|---|---|---|
| Dated values with a legal reference on each value | OpenFisca legislation parameters | https://openfisca.readthedocs.io/en/latest/coding-the-legislation/legislation_parameters.html |
| Value history with metadata and source links | PolicyEngine parameters | https://policyengine.github.io/policyengine-core/usage/parameters.html |
| Worked examples tested on every change | OpenFisca YAML tests | https://openfisca.readthedocs.io/en/latest/coding-the-legislation/writing_yaml_tests.html |
| Logic tied to its paragraph of law; general rule with ranked exceptions | Catala (Inria) | https://arxiv.org/pdf/2103.03198 |
| Exceptions, rules changing over time, jurisdiction and authorship | OASIS LegalRuleML Core Specification 1.0, an OASIS Standard since 2021 | https://www.oasis-open.org/?p=7617 |
| Logic checked by a solver | SMT-LIB, the standard solver language (version 2.7) | https://smt-lib.org/ |
| AI drafts, solver checks, applied to SNAP | University of Maryland study of CalFresh hearings, 2025: the solver matched the judges in 42 of 43 cases | https://arxiv.org/html/2512.12109v2 |
| Machine check of every file | JSON Schema 2020-12 | https://json-schema.org/specification |
| Release numbers | Semantic Versioning 2.0.0 | https://semver.org/ |
| Federal layer with each State's rules on top | PolicyEngine US parameters | https://policyengine.github.io/policyengine.py/reference/parameters_us.html |
| One codebase serving federal and each State's filing | Code for America vita-min | https://github.com/codeforamerica/vita-min |
| Open, shared rules for benefit eligibility | Beeck Center, Georgetown, 2022 | https://beeckcenter.georgetown.edu/?p=7443 |

No body certifies rules as code. These are the public patterns each part follows.
